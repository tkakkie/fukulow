import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { delivery, fixtureDir, type Mutate } from './realtime-fixture-test-helpers.ts'
import { checkFixtures } from './realtime-fixtures.ts'
import { defaultDir, partitionScenarios } from './realtime-scenarios.ts'

const script = join(import.meta.dirname, 'realtime-fixtures.ts')

const problemsOf = (mutate: Mutate, raw?: { file: string; text: string }) => checkFixtures(fixtureDir(mutate, raw)).join('\n')

describe('realtime fixtures: the committed contract/realtime/', () => {
  it('is valid (this is the CI gate: a broken fixture fails npm test)', () => {
    expect(checkFixtures(defaultDir)).toEqual([])
  })

  it('has delivery and client scenarios with unique ids', () => {
    const ids = (kind: string) => readFileSync(join(defaultDir, kind, kind === 'client' ? 'order-and-gaps.json' : 'history.json'), 'utf8')
    expect(ids('client')).toContain('out-of-order-ack-and-websocket')
    expect(ids('delivery')).toContain('"kind": "delivery"')
  })
})

describe('realtime fixtures: validation', () => {
  it('accepts the minimal valid fixtures (positive control)', () => {
    expect(checkFixtures(fixtureDir())).toEqual([])
  })

  it('runs P8 server vocabulary and rejects invalid Unread steps and references', () => {
    const steps = [
      { do: 'mark_read', as: 'alice', channel: 'general', read_seq: 2, expect_read_seq: 2 },
      { do: 'unread', as: 'alice', channel: 'general', expect: { as_of_seq: 2, read_seq: 2, main_unread_count: 0, unread_count: 0, topic_counts: {} } },
    ]
    const unread = (f: any) => { f.delivery.scenarios[0].covers = ['P8']; f.delivery.scenarios[0].steps = structuredClone(steps) }
    expect(problemsOf(unread)).toBe('')
    expect(problemsOf((f) => { unread(f); delete f.delivery.scenarios[0].steps[1].expect.as_of_seq })).toContain('missing required property "as_of_seq"')
    expect(problemsOf((f) => { unread(f); f.delivery.scenarios[0].steps[1].expect.as_of_seq = -1 })).toContain('below the minimum')
    expect(problemsOf((f) => { unread(f); f.delivery.scenarios[0].steps[0].read_seq = -1 })).toContain('below the minimum')
    expect(problemsOf((f) => { unread(f); f.delivery.scenarios[0].steps[1].as = 'unknown' })).toContain('undeclared member unknown')
    expect(problemsOf((f) => { unread(f); f.delivery.scenarios[0].steps[0].channel = 'unknown' })).toContain('undeclared channel unknown')
    expect(problemsOf((f) => { unread(f); delete f.delivery.scenarios[0].steps[1].expect.unread_count })).toContain('missing required property "unread_count"')
  })

  it('validates running P8 controller baselines and rejects protocol-only Unread vocabulary', () => {
    const unread = JSON.parse(readFileSync(join(defaultDir, 'client/unread.json'), 'utf8'))
    const useUnread = (f: any) => { f.client = structuredClone(unread) }
    expect(problemsOf(useUnread)).toBe('')
    expect(problemsOf((f) => { useUnread(f); delete f.client.scenarios[0].layer })).toContain('planned vocabulary')
    const baseline = (f: any) => f.client.scenarios[0].steps.find((s: any) => s.input.type === 'unread_result').input
    expect(problemsOf((f) => { useUnread(f); delete baseline(f).baseline.as_of_seq })).toContain('missing required property "as_of_seq"')
    expect(problemsOf((f) => { useUnread(f); baseline(f).baseline.as_of_seq = -1 })).toContain('below the minimum')
    expect(problemsOf((f) => { useUnread(f); baseline(f).respond_to = 'unknown' })).toContain('not bound by an earlier step')
  })

  it('rejects malformed JSON', () => {
    expect(problemsOf(() => {}, { file: 'client/broken.json', text: '{ "kind": "client", ' })).toContain('client/broken.json: invalid JSON')
  })

  it('rejects a schema-invalid file: missing required, unknown property, bad enum, bad pattern', () => {
    expect(problemsOf((f) => delete f.client.scenarios[0].steps)).toContain('missing required property "steps"')
    expect(problemsOf((f) => (f.client.scenarios[0].extra = 1))).toContain('unknown property')
    expect(problemsOf((f) => (f.client.scenarios[0].covers = ['C42']))).toContain('expected one of')
    expect(problemsOf((f) => (f.client.scenarios[0].id = 'Not Kebab'))).toContain('does not match')
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[1].do = 'subscribe_all'))).toContain('unknown do "subscribe_all"')
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].input.has_more = 'no'))).toContain('expected boolean')
  })

  it('requires every rust.existing_tests entry to be a path.rs::test_name citation (#904)', () => {
    const cite = (entry: string) => problemsOf((f) => (f.delivery.scenarios[0].rust.existing_tests = [entry]))
    expect(cite('server/tests/a.rs::some_test')).toBe('')
    for (const bad of ['server/tests/a.rs:some_test', 'some_test', 'web/src/a.test.ts::some_test', 'server/tests/a.rs::'])
      expect(cite(bad)).toContain(`${JSON.stringify(bad)} does not match`)
  })

  it('rejects a non-fixture file and a kind that does not match its directory', () => {
    expect(problemsOf(() => {}, { file: 'client/notes.txt', text: 'x' })).toContain('only .json files')
    expect(problemsOf((f) => (f.client.kind = 'delivery'))).toContain('does not match the directory')
  })

  it('rejects a delivery scenario in the client directory (and the reverse)', () => {
    const dir = fixtureDir()
    writeFileSync(join(dir, 'client/wrong.json'), JSON.stringify(delivery).replace('valid-delivery', 'other-delivery'))
    expect(checkFixtures(dir).join('\n')).toMatch(/client\/wrong\.json/)
  })

  it('rejects duplicate scenario ids across files', () => {
    expect(problemsOf((f) => (f.client.scenarios[0].id = 'valid-delivery'))).toContain('id also used in')
  })

  it('only treats an any_of label as bound when every alternative binds it to the same effect type', () => {
    const respond = (f: any) => (f.client.scenarios[0].steps[1].input = { type: 'ack', respond_to: 'x', message: { created_seq: 1 } })
    const withAnyOf = (alternatives: unknown[]) => (f: any) => {
      f.client.scenarios[0].steps[0].effects.required = [{ any_of: alternatives }]
      respond(f)
    }
    expect(problemsOf(withAnyOf([{ type: 'send', as: 'x' }, { type: 'wait' }]))).toContain('respond_to x is not bound')
    expect(problemsOf(withAnyOf([{ type: 'send', as: 'x' }, { type: 'wait', as: 'x' }]))).toContain('respond_to x is not bound')
    expect(problemsOf(withAnyOf([{ type: 'send', as: 'x', channel: 'A' }, { type: 'send', as: 'x', channel: 'B' }]))).toBe('')
    expect(problemsOf((f: any) => {
      f.client.scenarios[0].steps[0].effects.required = [{ type: 'send', times: 0, as: 'x' }]
      respond(f)
    })).toContain('respond_to x is not bound')
  })

  it('rejects times inside any_of and a range for the singular message', () => {
    expect(problemsOf((f) => (f.client.scenarios[0].steps[0].effects.required = [{ any_of: [{ type: 'send', times: 1 }, { type: 'wait' }] }]))).toContain('times is not allowed inside any_of')
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].input = { type: 'message', seq: 1, kind: 'create', channel: 'A', message: { from: 1, to: 2 } }))).toContain('a single message cannot be a range')
  })

  it('compares replay gate channels independent of JSON property order', () => {
    const ref = (order: 'a' | 'b') => (order === 'a' ? { group: 'g', from: 1, to: 2 } : { to: 2, group: 'g', from: 1 })
    const gate = (f: any) => {
      const d = f.delivery.scenarios[0]
      d.setup.channels.push({ id: 'g', organization: 'o1', visibility: 'public', creator: 'alice', count: 2, messages: 1 })
      d.steps.push({ do: 'hold_replay', channel: ref('a') }, { do: 'release_replay', channel: ref('b') })
    }
    expect(problemsOf(gate)).not.toContain('no hold_replay')
  })

  it('names the channel_not_found rule correctly', () => {
    expect(problemsOf((f) => f.delivery.scenarios[0].steps[2].events.push({ type: 'error', code: 'channel_not_found' }))).toContain('channel_not_found needs a channel')
  })

  it('rejects dangling references in client scenarios', () => {
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].input.respond_to = 'nope'))).toContain('not bound by an earlier step')
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].input = { type: 'ack', respond_to: 'f0', message: { created_seq: 1 } }))).toContain('answers a send effect')
    expect(problemsOf((f) => f.client.scenarios[0].steps[1].input.messages.push({ created_seq: 2, from: 2, to: 3 }))).toContain('seq cannot be combined')
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].observe.channels.A.visible = [3, 2]))).toContain('strictly ascending')
    expect(problemsOf((f) => (f.client.scenarios[0].never = [{ type: 'send', as: 'x' }]))).toContain('cannot bind a label')
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].input = { type: 'membership_check_result', respond_to: 'f0', status: 200 }))).toContain('answers a membership_check effect')
  })

  it('validates proposed scenarios and allows planned vocabulary only in them; runners partition them out', () => {
    const topicPage = (f: any) => (f.client.scenarios[0].steps[1].input.messages = [{ created_seq: 1, topic: 'T' }, { from: 2, to: 3 }])
    const propose = (f: any) => (f.client.scenarios[0].proposed = { owner: ['#138'] })
    expect(problemsOf(topicPage)).toContain('input.messages[0].topic is planned vocabulary; mark the scenario proposed')
    expect(problemsOf((f) => f.delivery.scenarios[0].steps.push({ do: 'main_timeline', as: 'alice', channel: 'general', query: { as_of_seq: 0 }, expect: { status: 200, as_of_seq: 0, items: [], has_more: false } }))).toBe('')
    expect(problemsOf((f) => (f.delivery.scenarios[0].covers = ['P8']))).toBe('')
    expect(problemsOf((f) => (f.client.scenarios[0].covers = ['P8']))).toContain('covers is planned vocabulary')
    expect(problemsOf((f) => (f.client.scenarios[0].covers = ['P1']))).toContain('covers is planned vocabulary')
    // A planned key inside a forbidden or never pattern would silently match nothing; it must fail too.
    expect(problemsOf((f) => (f.client.scenarios[0].steps[1].effects = { forbidden: [{ type: 'fetch_history', before_position: 4 }] }))).toContain('before_position is planned vocabulary')
    expect(problemsOf((f) => (topicPage(f), propose(f)))).toBe('')
    expect(problemsOf((f) => (f.delivery.scenarios[0].proposed = { owner: ['#137'] }))).toBe('')
    // A proposed scenario is still fully validated.
    expect(problemsOf((f) => (propose(f), (f.client.scenarios[0].proposed.owner = ['137'])))).toContain('does not match')
    expect(problemsOf((f) => (propose(f), (f.client.scenarios[0].steps[1].input.respond_to = 'nope')))).toContain('not bound by an earlier step')
    const lines = (mainTimeline: unknown) => (f: any) => (propose(f), (f.client.scenarios[0].steps[1].observe.channels.A.main_timeline = mainTimeline))
    expect(problemsOf(lines([{ created_seq: 1 }, { topic: 'T', position: 3, message_count: 2 }]))).toBe('')
    expect(problemsOf(lines([{ created_seq: 3 }, { topic: 'T', position: 2, message_count: 2 }]))).toContain('strictly ascending')
    expect(problemsOf(lines([{ topic: 'T', position: 2, message_count: 1 }, { topic: 'T', position: 3, message_count: 2 }]))).toContain('more than once')
    const all = [{ id: 'a' }, { id: 'b', proposed: { owner: ['#137'] } }]
    expect(partitionScenarios(all)).toEqual({ running: [all[0]], proposed: [all[1]] })
  })

  it('validates implemented delivery timeline vocabulary and keeps pure protocol projections gated', () => {
    const timeline = (f: any): any => {
      f.delivery.scenarios[0].covers = ['P2', 'P5']
      const step = {
        do: 'main_timeline', as: 'alice', channel: 'general', query: { as_of_seq: 10, before_position: 8 },
        expect: { status: 200, as_of_seq: 10, items: [
          { kind: 'message', message: { created_seq: 4 } },
          { kind: 'topic', topic: { name: 'T', last_seq: 7, message_count: 2 } },
        ], has_more: true },
      }
      f.delivery.scenarios[0].steps.push(step)
      return step
    }
    expect(problemsOf((f) => timeline(f))).toBe('')
    expect(problemsOf((f) => { timeline(f).query.before = 8 })).toContain('before: unknown property')
    expect(problemsOf((f) => { timeline(f).expect.lines = [] })).toContain('lines: unknown property')
    expect(problemsOf((f) => { timeline(f).expect.items[0].kind = 'plain' })).toContain('unknown kind')
    expect(problemsOf((f) => { timeline(f).expect.items.reverse() })).toContain('strictly ascending')
    expect(problemsOf((f) => { const items = timeline(f).expect.items; items.push({ kind: 'topic', topic: { name: 'T', last_seq: 8, message_count: 3 } }) })).toContain('more than once')
    expect(problemsOf((f) => { f.delivery.scenarios[0].steps.push({ do: 'post', as: 'alice', channel: 'general', topic_name: 'T' }) })).toBe('')
    expect(problemsOf((f) => { f.delivery.scenarios[0].steps[0] = { do: 'post', as: 'alice', channel: 'general', topic_id: 'T' } })).toContain('topic_id: unknown property')
    expect(problemsOf((f) => { f.client.scenarios[0].steps[1].input = { type: 'main_timeline_result', respond_to: 'f0', as_of_seq: 10, items: [], has_more: false } })).toContain('planned vocabulary')
  })

  it('allows Topic Reply and Unread vocabulary only at the controller layer', () => {
    const topic = (f: any) => {
      f.client.scenarios[0].layer = 'controller'
      f.client.scenarios[0].covers = ['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7']
      f.client.scenarios[0].steps[1].input.messages = [{ created_seq: 1, topic: 'T' }]
    }
    expect(problemsOf(topic)).toBe('')
    expect(problemsOf(f => { topic(f); delete f.client.scenarios[0].layer })).toContain('planned vocabulary')
    expect(problemsOf(f => { topic(f); f.client.scenarios[0].covers = ['P8'] })).toBe('')
  })

  it('rejects dangling references in delivery scenarios', () => {
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[1].socket = 'ghost'))).toContain('socket ghost is not connected')
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[1].channel = 'nowhere'))).toContain('undeclared channel nowhere')
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[0].as = 'mallory'))).toContain('undeclared member mallory')
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[2].events[0].seqs = [2, 1]))).toContain('strictly ascending')
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[2].events.unshift({ type: 'silent', barrier: { channel: 'general', caught_up_seq: 2 } })))).toContain('silent must be the last')
    expect(problemsOf((f) => (f.delivery.scenarios[0].steps[2].events[0] = { type: 'message', channel: 'general', from_post: 'p9' }))).toContain('from_post p9')
    expect(problemsOf((f) => f.delivery.scenarios[0].steps.splice(1, 0, { do: 'hold_replay', channel: 'general' }))).toContain('never released')
  })

  it('rejects empty message seqs, including with from_post, while preserving other empty lists', () => {
    for (const withPost of [false, true]) {
      expect(problemsOf((f) => {
        const d = f.delivery.scenarios[0]
        d.steps.splice(2, 0, { do: 'post', as: 'alice', channel: 'general', label: 'p1' })
        d.steps[3].events[0] = { type: 'message', channel: 'general', seqs: [], ...(withPost ? { from_post: 'p1' } : {}) }
      })).toContain('message needs at least one seq when seqs is specified')
    }
    expect(problemsOf((f) => {
      const d = f.delivery.scenarios[0]
      d.steps.push(
        { do: 'post', as: 'alice', channel: 'general', label: 'p1' },
        { do: 'expect', socket: 's1', events: [{ type: 'message', channel: 'general', from_post: 'p1' }] },
        { do: 'history', as: 'alice', channel: 'general', query: { after_seq: 3 }, expect: { status: 200, seqs: [], has_more: false } },
      )
      f.client.scenarios[0].steps[1].observe.channels.A.cursor = 0
      f.client.scenarios[0].steps[1].observe.channels.A.visible = []
      f.client.scenarios[0].steps[1].input.messages = []
    })).toBe('')
  })

  it('rejects members on a public Channel, even an empty list; accepts private members', () => {
    for (const members of [[], ['alice']]) {
      expect(problemsOf((f) => (f.delivery.scenarios[0].setup.channels[0].members = members))).toContain('public channel general cannot specify members')
    }
    expect(problemsOf((f) => {
      const c = f.delivery.scenarios[0].setup.channels[0]
      c.visibility = 'private'
      c.members = []
    })).toBe('')
  })

  it('requires a declared concrete Channel and watermark for every silence barrier', () => {
    const silent = (barrier?: unknown) => (f: any) => f.delivery.scenarios[0].steps[2].events.push({ type: 'silent', ...(barrier === undefined ? {} : { barrier }) })
    expect(problemsOf(silent())).toContain('missing required property "barrier"')
    expect(problemsOf(silent({ channel: 'ghost', caught_up_seq: 2 }))).toContain('undeclared channel ghost')
    expect(problemsOf(silent({ channel: 'general' }))).toContain('missing required property "caught_up_seq"')
    expect(problemsOf(silent({ channel: { group: 'g', from: 1, to: 2 }, caught_up_seq: 0 }))).toContain('expected string')
    expect(problemsOf(silent({ channel: 'general', caught_up_seq: 2 }))).toBe('')
  })
})

describe('realtime fixtures: the CI entry point fails on an invalid fixture', () => {
  const run = (dir?: string) => spawnSync(process.execPath, dir ? [script, dir] : [script], { encoding: 'utf8' })

  it('exits 0 for the committed fixtures', () => {
    const result = run()
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('realtime fixtures OK')
    expect(result.stdout).toContain('proposed (not executed by production runners)')
    for (const id of ['unread-reconnect-larger-baseline-then-read-position-wins', 'unread-topic-only-mark-read-equal-baseline-both-orders']) {
      expect(result.stdout).toContain(`proposed ${id} (owner #143): Not executed by the production web controller`)
    }
  })

  it('exits 1 and names the file for a malformed, a schema-invalid and a dangling fixture', () => {
    for (const [mutate, raw, expected] of [
      [() => {}, { file: 'delivery/broken.json', text: '[' }, 'delivery/broken.json: invalid JSON'],
      [(f: { client: any }) => delete f.client.scenarios[0].title, undefined, 'missing required property "title"'],
      [(f: { client: any }) => (f.client.scenarios[0].steps[1].input.respond_to = 'nope'), undefined, 'not bound by an earlier step'],
    ] as const) {
      const result = run(fixtureDir(mutate as Mutate, raw))
      expect(result.status).toBe(1)
      expect(result.stderr).toContain(expected)
    }
  })
})

describe('realtime fixtures: scenario file sets', () => {
  it('summarises .json files only in the CLI, so a hidden non-JSON file is not read', () => {
    const dir = fixtureDir(() => {}, { file: 'client/.notes', text: 'not json' })
    writeFileSync(join(dir, 'delivery/.notes'), 'not json')
    const result = spawnSync(process.execPath, [script, dir], { encoding: 'utf8' })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain('delivery: 1 running, 0 proposed')
    expect(result.stdout).toContain('client: 1 running, 0 proposed')
  })
})

it('validates running Reply delivery labels and pages', () => {
  const replies = (f: any) => {
    f.delivery.scenarios[0].covers = ['P1', 'P6', 'P7']
    f.delivery.scenarios[0].steps.push(
      { do: 'post', as: 'alice', channel: 'general', label: 'root' },
      { do: 'post', as: 'alice', channel: 'general', reply_to: 'root', label: 'child' },
      { do: 'reply_chain', as: 'alice', channel: 'general', anchor: 'child', query: { after_seq: 0, limit: 2 }, expect: { status: 200, root: 'root', seqs: [3, 4], has_more: false } },
    )
    return f.delivery.scenarios[0].steps
  }
  expect(problemsOf(replies)).toBe('')
  expect(problemsOf(f => { replies(f).at(-2).reply_to = 'missing' })).toContain('reply_to missing is not a label of an earlier post')
  expect(problemsOf(f => { replies(f).at(-1).anchor = 'missing' })).toContain('anchor missing is not a label of an earlier post')
  expect(problemsOf(f => { replies(f).at(-1).expect.root = 'missing' })).toContain('root missing is not a label of an earlier post')
  expect(problemsOf(f => { replies(f).at(-1).expect.seqs.reverse() })).toContain('strictly ascending')
})

it('validates Reply response binding and rejects unordered or duplicate chain observations', () => {
  const replies = (f: any) => {
    const s = f.client.scenarios[0]
    s.layer = 'controller'; s.covers = ['P1', 'P6', 'P7']
    s.steps = [
      { input: { type: 'open_reply_chain', channel: 'A', message: { created_seq: 1 } },
        effects: { required: [{ type: 'fetch_reply_chain', channel: 'A', anchor: 'id1', after_seq: 0, as: 'r0' }] } },
      { input: { type: 'reply_chain_result', respond_to: 'r0', root_id: 'id1', has_more: false,
        messages: [{ created_seq: 1 }, { created_seq: 3, reply_to: 'id1', reply_root_id: 'id1' }] },
        observe: { channels: { A: { reply_chain: { root_id: 'id1', visible: [1, 3], has_more: false } } } } },
    ]
    return s
  }
  expect(problemsOf(replies)).toBe('')
  expect(problemsOf(f => { replies(f).steps[1].input.respond_to = 'missing' })).toContain('respond_to missing')
  expect(problemsOf(f => { replies(f).steps[0].effects.required[0].type = 'fetch_history' })).toContain('fetch_reply_chain')
  expect(problemsOf(f => { replies(f).steps[1].observe.channels.A.reply_chain.visible = [3, 1] })).toContain('strictly ascending')
  expect(problemsOf(f => { replies(f).steps[1].observe.channels.A.reply_chain.visible = [1, 1] })).toContain('strictly ascending')
  expect(problemsOf(f => { delete replies(f).layer })).toContain('planned vocabulary')
})
