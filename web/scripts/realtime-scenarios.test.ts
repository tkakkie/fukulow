import { describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { client, fixtureDir } from './realtime-fixture-test-helpers.ts'
import {
  expandSeqs,
  loadClientScenario,
  loadClientScenarios,
  runClientScenario,
  type ClientScenario,
  type ClientUnderTest,
  type Effect,
  type Message,
  type ObservedChannel,
  type ResolvedInput,
} from './realtime-scenarios.ts'

describe('realtime fixtures: validation', () => {
  it('expands seq lists and rejects descending ones', () => {
    expect(expandSeqs([{ from: 1, to: 3 }, 7])).toEqual([1, 2, 3, 7])
    expect(expandSeqs([])).toEqual([])
    expect(expandSeqs([3, 3])).toBeNull()
    expect(expandSeqs([{ from: 5, to: 4 }])).toBeNull()
  })
})

// One loader, three file sets kept from before #866: the scenario list reads `.json` files in name order,
// the by-id lookup reads every file, and the CLI summary reads `.json` files only.
describe('realtime fixtures: scenario file sets', () => {
  const extraClient = (name: string, id: string) => ({ file: `client/${name}`, text: JSON.stringify({ kind: 'client', scenarios: [{ ...client.scenarios[0], id }] }) })

  it('lists client scenarios from .json files only, in file name order', () => {
    const dir = fixtureDir(() => {}, extraClient('a-first.json', 'first-by-name'))
    writeFileSync(join(dir, 'client/z.txt'), JSON.stringify({ kind: 'client', scenarios: [{ ...client.scenarios[0], id: 'not-json' }] }))
    expect(loadClientScenarios(dir).map((s) => s.id)).toEqual(['first-by-name', 'valid-client'])
  })

  it('looks a client scenario up by id in every file, .json or not', () => {
    const dir = fixtureDir(() => {}, extraClient('extra.txt', 'only-in-txt'))
    expect(loadClientScenario('only-in-txt', dir).id).toBe('only-in-txt')
    expect(() => loadClientScenario('missing', dir)).toThrow('no client scenario missing')
  })
})

// ---------------------------------------------------------------------------------------------------------
// Client pilot: proves a client scenario is executable. This file holds no sync protocol.

/**
 * THROWAWAY stand-in for the pilot only (removed when #96 lands). It understands exactly the inputs of the
 * out-of-order trace and keeps just enough state to answer them; it is not the sync protocol. The options
 * break it on purpose so the tests show the runner fails a client that violates the fixture.
 */
function pilotStandIn(bug: 'fills-at-once' | 'cursor-jumps-on-ack' | 'stale-timer-fills' | null = null): ClientUnderTest {
  const held = new Map<number, Message>()
  let cursor: number | null = null
  let pending: { client_message_id: string; state: string }[] = []
  let requests = 0
  const advance = () => {
    while (cursor !== null && held.has(cursor + 1)) cursor++
  }
  const fill = (): Effect[] => [{ type: 'fetch_history', channel: 'A', page: 'after', seq: cursor, request: ++requests }]
  return {
    feed(input: ResolvedInput) {
      switch (input.type) {
        case 'session_start':
          return [{ type: 'connect' }]
        case 'watch':
          return [{ type: 'fetch_history', channel: 'A', page: 'latest', request: ++requests }]
        case 'history_result':
          for (const m of input.messages ?? []) held.set(m.created_seq, m)
          cursor = Math.max(...held.keys())
          return [{ type: 'subscribe', channel: 'A', after_seq: cursor }]
        case 'user_send':
          pending = [{ client_message_id: input.client_message_id as string, state: 'sending' }]
          return [{ type: 'send', channel: 'A', client_message_id: input.client_message_id }]
        case 'ack': {
          const m = input.message as Message
          pending = []
          held.set(m.created_seq, m)
          if (bug === 'cursor-jumps-on-ack') cursor = m.created_seq
          if (bug === 'fills-at-once') return fill()
          return cursor !== null && m.created_seq > cursor + 1 ? [{ type: 'wait', purpose: 'reorder_grace', channel: 'A' }] : []
        }
        case 'message':
          held.set((input.message as Message).created_seq, input.message as Message)
          advance()
          return []
        case 'timer_elapsed': {
          const gap = [...held.keys()].some((s) => cursor !== null && s > cursor + 1)
          return gap || bug === 'stale-timer-fills' ? fill() : []
        }
        default:
          return []
      }
    },
    observe() {
      return { channels: { A: { state: 'ready', cursor, messages: [...held.values()].sort((a, b) => a.created_seq - b.created_seq), pending } } }
    },
  }
}


describe('realtime fixtures: client pilot (out-of-order 100, 102, 101 via ack and WebSocket)', () => {
  const pilot = loadClientScenario('out-of-order-ack-and-websocket')

  it('a client that satisfies the fixture passes: effects, observations and label binding are executable', () => {
    expect(runClientScenario(pilot, pilotStandIn())).toEqual([])
  })

  it('fails a client that fills inside the grace period (forbidden effect)', () => {
    expect(runClientScenario(pilot, pilotStandIn('fills-at-once')).join('\n')).toContain('forbidden effect')
  })

  it('fails a client that moves the cursor over the gap (observation)', () => {
    expect(runClientScenario(pilot, pilotStandIn('cursor-jumps-on-ack')).join('\n')).toContain('cursor is 102, expected 100')
  })

  it('fails a client that fills on a stale timer (forbidden effect after the gap closed)', () => {
    expect(runClientScenario(pilot, pilotStandIn('stale-timer-fills')).join('\n')).toContain('forbidden effect')
  })
})

// P8 independent reference. Production controller coverage is in unread-projections.test.ts. Transport effects bind fixture responses;
// the model retains unique Channel events and recomputes counts from the winning REST baseline.
type UnreadBaseline = NonNullable<ObservedChannel['unread']>
type UnreadBug = 'accept-covered' | 'no-dedup' | 'global-dedup' | 'accept-older' | 'accept-older-position'
  | 'accept-stale-topic-count' | 'drop-early' | 'drop-on-reconnect' | 'drop-suffix' | 'count-own'
function unreadReference(bug?: UnreadBug): ClientUnderTest {
  const channels = new Map<string, { baseline?: UnreadBaseline; events: Message[] }>()
  let request = 0
  const effect = (type: string, fields: Record<string, unknown> = {}): Effect[] => [{ type, ...fields, request: ++request }]
  return {
    feed(input) {
      const channel = (input.channel ?? input.respond_to?.channel) as string
      const state = channels.get(channel) ?? { events: [] }
      if (channel) channels.set(channel, state)
      switch (input.type) {
        case 'session_start': return effect('connect')
        case 'watch': return effect('fetch_history', { channel, page: 'latest' })
        case 'history_result': return effect('subscribe', { channel, after_seq: Math.max(0, ...input.messages!.map(m => m.created_seq)) })
        case 'load_unread': return effect('fetch_unread', { channel })
        case 'socket_closed': return effect('wait', { purpose: 'reconnect_backoff' })
        case 'timer_elapsed': return effect('connect')
        case 'connection_ready':
          if (bug === 'drop-on-reconnect') for (const c of channels.values()) c.events = []
          return []
        case 'message': {
          const message = input.message!
          if (bug === 'drop-early' && !state.baseline) return []
          const seen = bug === 'global-dedup' ? [...channels.values()].flatMap(c => c.events) : state.events
          if (bug === 'no-dedup' || !seen.some(m => m.created_seq === message.created_seq)) state.events.push(message)
          return []
        }
        case 'unread_result': {
          const next = input.baseline as UnreadBaseline
          const old = state.baseline
          if (!old || bug === 'accept-older' || next.as_of_seq > old.as_of_seq
            || (next.as_of_seq === old.as_of_seq && (bug === 'accept-older-position' || next.read_seq > old.read_seq
              || (next.read_seq === old.read_seq && (bug === 'accept-stale-topic-count'
                || (next.unread_count <= old.unread_count && next.main_unread_count <= old.main_unread_count)))))) {
            state.baseline = next
            if (bug === 'drop-suffix') state.events = []
          }
          return []
        }
        default: return []
      }
    },
    observe() {
      return { channels: Object.fromEntries([...channels].map(([id, { baseline, events }]) => {
        const suffix = baseline ? events.filter(m => (bug === 'accept-covered' || m.created_seq > baseline.as_of_seq)
          && m.created_seq > baseline.read_seq && (bug === 'count-own' || m.sender !== 'me')) : []
        return [id, { cursor: null, messages: [], pending: [], ...(baseline ? { unread: {
          ...baseline,
          main_unread_count: baseline.main_unread_count + suffix.filter(m => !m.topic).length,
          unread_count: baseline.unread_count + suffix.length,
        } } : {}) }]
      })) }
    },
  }
}

describe('realtime fixtures: P8 Unread reference merge', () => {
  const events = loadClientScenario('unread-events-before-rest-late-duplicate-and-replay')
  const reconnect = loadClientScenario('unread-reconnect-larger-baseline-then-read-position-wins')
  const topicRead = loadClientScenario('unread-topic-only-mark-read-equal-baseline-both-orders')

  it('unread-events-before-rest-late-duplicate-and-replay', () => {
    expect(runClientScenario(events, unreadReference())).toEqual([])
  })

  it('unread-reconnect-larger-baseline-then-read-position-wins', () => {
    expect(runClientScenario(reconnect, unreadReference())).toEqual([])
  })

  it('unread-topic-only-mark-read-equal-baseline-both-orders', () => {
    expect(runClientScenario(topicRead, unreadReference())).toEqual([])
  })

  it.each([
    ['accept-covered', events], ['no-dedup', events], ['global-dedup', events],
    ['drop-early', events], ['drop-on-reconnect', events], ['count-own', events],
    ['accept-older', reconnect], ['accept-older-position', reconnect], ['drop-suffix', reconnect],
    ['accept-stale-topic-count', topicRead],
  ] as const)('rejects %s merge logic', (bug, scenario) => {
    expect(runClientScenario(scenario, unreadReference(bug)).join('\n')).toContain(' unread is')
  })
})

describe('realtime fixtures: runner semantics', () => {
  const scripted = (emit: (input: ResolvedInput) => Effect[]): ClientUnderTest => ({
    feed: emit,
    observe: () => ({ channels: {} }),
  })
  const scenario = (steps: unknown[], never: unknown[] = []) => ({ id: 't', steps, never }) as unknown as ClientScenario

  it('rejects a missing Unread observation', () => {
    const steps = [{ input: { type: 'watch', channel: 'A' }, observe: { channels: { A: { unread: {
      as_of_seq: 0, read_seq: 0, main_unread_count: 0, unread_count: 0,
    } } } } }]
    expect(runClientScenario(scenario(steps), scripted(() => [])).join()).toContain('unread is undefined, expected')
  })

  it('needs required effects, supports any_of, times and ordered, and ignores extra effect fields', () => {
    const steps = [
      { input: { type: 'watch', channel: 'A' }, effects: { required: [{ any_of: [{ type: 'connect' }, { type: 'wait' }] }, { type: 'fetch_history', times: 2 }], ordered: true } },
    ]
    const ok = scripted(() => [{ type: 'wait', extra: 1 }, { type: 'fetch_history' }, { type: 'fetch_history' }])
    expect(runClientScenario(scenario(steps), ok)).toEqual([])
    expect(runClientScenario(scenario(steps), scripted(() => [{ type: 'fetch_history' }])).join()).toContain('missing required effect')
    expect(runClientScenario(scenario(steps), scripted(() => [{ type: 'wait' }, { type: 'fetch_history' }])).join()).toContain('expected 2')
    expect(runClientScenario(scenario(steps), scripted(() => [{ type: 'fetch_history' }, { type: 'fetch_history' }, { type: 'wait' }])).join()).toContain('listed order')
  })

  it('accepts times: 0 when nothing is emitted and fails when something is', () => {
    const steps = [{ input: { type: 'watch', channel: 'A' }, effects: { required: [{ type: 'fetch_history', times: 0 }] } }]
    expect(runClientScenario(scenario(steps), scripted(() => []))).toEqual([])
    expect(runClientScenario(scenario(steps), scripted(() => [{ type: 'fetch_history' }])).join()).toContain('expected 0')
  })

  it('does not truncate a range given as the singular message', () => {
    const steps = [{ input: { type: 'message', seq: 1, kind: 'create', channel: 'A', message: { from: 1, to: 3 } } }]
    let fed = false
    expect(runClientScenario(scenario(steps), scripted(() => ((fed = true), []))).join()).toContain('not a range')
    expect(fed).toBe(false)
  })

  it('checks never-effects in every step and respond_to binding', () => {
    const steps = [
      { input: { type: 'watch', channel: 'A' }, effects: { required: [{ type: 'send', as: 'x' }] } },
      { input: { type: 'timer_elapsed', respond_to: 'x' } },
    ]
    const seen: unknown[] = []
    const client = scripted((input) => {
      seen.push(input.respond_to)
      return input.type === 'watch' ? [{ type: 'send', request: 7 }] : [{ type: 'connect' }]
    })
    expect(runClientScenario(scenario(steps, [{ type: 'connect' }]), client).join()).toContain('never-effect')
    expect(seen[1]).toEqual({ type: 'send', request: 7 }) // the client gets its own effect back
  })

  it('skips only_if steps whose condition does not hold', () => {
    const steps = [
      { input: { type: 'socket_closed', code: 4008 }, only_if: 'socket_open', effects: { forbidden: [{ type: 'connect' }] } },
      { input: { type: 'session_start' } },
      { input: { type: 'connection_ready' }, only_if: 'connect_pending' },
      { input: { type: 'socket_closed', code: 4008 }, only_if: 'socket_open', effects: { forbidden: [{ type: 'connect' }] } },
    ]
    const log: string[] = []
    const client = scripted((input) => {
      log.push(input.type)
      return input.type === 'session_start' || input.type === 'socket_closed' ? [{ type: 'connect' }] : []
    })
    // 1st closed: skipped (no socket yet). session_start emits connect, ready delivered, 2nd closed runs and fails.
    expect(runClientScenario(scenario(steps), client).join()).toContain('forbidden effect')
    expect(log).toEqual(['session_start', 'connection_ready', 'socket_closed'])
  })
})
