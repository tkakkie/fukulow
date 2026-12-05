import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, ReactionEmoji, ReactionRequest, ReactionResponse, ReactorPage, Result } from './api'
import type { AccessLifetime, HistoryObservation, HistoryObservationResult } from './protocol-types'
import {
  REACTION_LIMIT_MESSAGE,
  REACTION_RATE_LIMITED_MESSAGE,
  REACTION_RETRY_EXPIRED_MESSAGE,
  REACTION_WRITES_DISABLED_MESSAGE,
} from './reaction-errors'
import { createReactions, REACTION_OPERATION_TTL_MS, REACTION_SETTLE_MS, type ReactionSync } from './reactions'
import { createReactorList } from './reactor-list'
import { reactionEmoji } from './reaction-emoji'
import { reactionWritesEnabled } from './reaction-writes'
import { createSession } from './session'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'

const GEN = '00000000-0000-4000-8000-000000000515'
const GEN_B = '00000000-0000-4000-8000-000000000629'

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    client_message_id: 'cm1',
    channel_id: 'c1',
    sender: 'u1',
    body: 'hello',
    created_at: '2026-12-01T00:00:00Z',
    created_seq: 1,
    version: 1,
    history_generation: GEN,
    reply_root_id: null,
    reply_to: null,
    topic_id: null,
    deleted: false,
    reactions_version: 0,
    reactions: [],
    my_reactions: [],
    ...overrides,
  }
}

function makeSync(initialMessages: Message[] = []) {
  let historyGeneration: string | undefined = GEN
  let historyEpoch = 1
  let issue = 3
  const messages = [...initialMessages]

  const observeHistoryResult = vi.fn<ReactionSync['observeHistoryResult']>(
    (result: HistoryObservation, capturedIssue: number | undefined, lifetime: AccessLifetime): HistoryObservationResult => {
      if (lifetime !== 'current') return 'ignored'
      if (capturedIssue !== undefined && capturedIssue !== issue) return 'stale'
      if (result.kind === 'failure' && result.status === 409 && result.error === 'history_generation_changed') {
        historyEpoch += 1
        issue += 1
        historyGeneration = undefined
        return 'reset'
      }
      if (result.kind === 'success' && result.generation && historyGeneration && result.generation !== historyGeneration) {
        historyEpoch += 1
        issue += 1
        historyGeneration = result.generation
        return 'reset'
      }
      return 'accepted'
    },
  )

  const applyReactionAck = vi.fn<ReactionSync['applyReactionAck']>(async (_ch, response) => {
    const idx = messages.findIndex(m => m.id === response.message_id)
    if (idx >= 0) {
      messages[idx] = {
        ...messages[idx],
        deleted: response.deleted,
        reactions_version: response.reactions_version,
        reactions: response.reactions,
        my_reactions: response.my_reactions,
      }
    }
  })

  return {
    messages,
    advanceGeneration(nextGen = GEN_B) {
      historyGeneration = nextGen
      historyEpoch += 1
      issue += 1
    },
    get: () => ({
      historyGeneration,
      historyEpoch,
      channels: {
        c1: {
          watched: true,
          state: 'ready',
          cursor: 1,
          messages,
          pending: [],
          versions: {},
          subscription: { id: 7, connection: 1 },
        } as never,
      },
    }),
    historyIssue: () => issue,
    observeHistoryResult,
    applyReactionAck,
  }
}

function okReaction(req: ReactionRequest, overrides: Partial<ReactionResponse> = {}): Result<ReactionResponse> {
  return {
    ok: true,
    data: {
      deleted: false,
      emoji: req.emoji,
      history_generation: GEN,
      member_id: req.member_id,
      message_id: 'm1',
      my_reactions: req.present ? [req.emoji] : [],
      observed_seq: 10,
      operation_event_seq: 10,
      operation_id: req.operation_id,
      present: req.present,
      reactions: req.present ? [{ emoji: req.emoji, count: 1 }] : [],
      reactions_version: 10,
      ...overrides,
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

describe('reactionWritesEnabled default gate', () => {
  it('defaults to false and sends no requests when disabled', async () => {
    expect(reactionWritesEnabled).toBe(false)
    vi.useFakeTimers()
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
    const controller = createReactions(makeSync(), { api, selfId: () => 'me' })
    const message = makeMessage()

    expect(controller.writesEnabled).toBe(false)
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS * 2)

    expect(api).not.toHaveBeenCalled()
    expect(controller.displayReactions('c1', message)).toEqual([])
    expect(controller.errorFor('c1', message.id)).toBeNull()
    controller.close()
    vi.useRealTimers()
  })
})

describe('createReactions controller (writesEnabled: true)', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('coalesces rapid toggles within 300ms into one final request', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    let idSeq = 0
    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      newId: () => `op-${++idSeq}`,
    })

    controller.toggle('c1', message, '👍') // add
    await vi.advanceTimersByTimeAsync(150)
    controller.toggle('c1', message, '👍') // remove
    await vi.advanceTimersByTimeAsync(150)
    controller.toggle('c1', message, '👍') // add (final intent)

    expect(api).not.toHaveBeenCalled()
    expect(controller.displayReactions('c1', message)).toEqual([
      { emoji: '👍', count: 1, reactedByMe: true, pending: true },
    ])

    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS - 1)
    expect(api).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(1)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api).toHaveBeenCalledWith('c1', 'm1', {
      operation_id: 'op-1',
      member_id: 'me',
      emoji: '👍',
      present: true,
      history_generation: GEN,
    })
    expect(sync.applyReactionAck).toHaveBeenCalledTimes(1)
    controller.close()
  })

  it('sends no request when rapid toggles return to the confirmed state before settle', async () => {
    const message = makeMessage({ reactions: [{ emoji: '👍', count: 2 }], my_reactions: ['👍'] })
    const sync = makeSync([message])
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

    controller.toggle('c1', message, '👍') // remove
    expect(controller.displayReactions('c1', message)).toEqual([
      { emoji: '👍', count: 1, reactedByMe: false, pending: true },
    ])
    await vi.advanceTimersByTimeAsync(100)
    controller.toggle('c1', message, '👍') // back to add (equal to confirmed)

    expect(controller.displayReactions('c1', message)).toEqual([
      { emoji: '👍', count: 2, reactedByMe: true, pending: false },
    ])
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS * 2)
    expect(api).not.toHaveBeenCalled()
    controller.close()
  })

  it('skips redundant POST when another Session adds the emoji during the 300ms settle', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(150)

    // Another Session adds the same emoji in client-core before settle expires
    sync.messages[0] = makeMessage({
      reactions_version: 2,
      reactions: [{ emoji: '👍', count: 1 }],
      my_reactions: ['👍'],
    })

    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).not.toHaveBeenCalled()
    controller.close()
  })

  it('does not trigger a fresh add when a receipt ACK shows a later removal without a newer local tap', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) =>
      okReaction(body, {
        present: true,
        reactions_version: 12,
        reactions: [],
        my_reactions: [],
      }),
    )
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)

    // Advance well past settle: no second POST should fire without a fresh tap
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS * 3)
    expect(api).toHaveBeenCalledTimes(1)
    controller.close()
  })

  it('keeps at most one request in flight per (Message, emoji) and sends the final intent after completion', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    const first = deferred<Result<ReactionResponse>>()
    const second = deferred<Result<ReactionResponse>>()
    let callCount = 0
    const api = vi.fn((_ch: string, _msg: string, _body: ReactionRequest) => {
      callCount += 1
      return callCount === 1 ? first.promise : second.promise
    })
    let idSeq = 0
    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      newId: () => `op-${++idSeq}`,
    })

    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][2].present).toBe(true)

    // Toggle off while first request is still in flight
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS * 2)
    expect(api).toHaveBeenCalledTimes(1)

    // First request resolves -> schedules settle for the newer intent (present: false)
    first.resolve(okReaction(api.mock.calls[0][2]))
    await Promise.resolve()
    await Promise.resolve()
    expect(api).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][2]).toMatchObject({ operation_id: 'op-2', present: false })

    second.resolve(okReaction(api.mock.calls[1][2]))
    await Promise.resolve()
    controller.close()
  })

  it('fences delayed generation-A responses and stale 409s through observeHistoryResult and drops retired queued work', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    const delayedOk = deferred<Result<ReactionResponse>>()
    const delayed409 = deferred<Result<ReactionResponse>>()
    let call = 0
    const api = vi.fn(() => {
      call += 1
      return call === 1 ? delayedOk.promise : delayed409.promise
    })
    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      accessLifetime: () => 'current',
    })

    // Dispatch two requests in generation A (issue 3), plus queue a third in settle
    controller.toggle('c1', message, '👍')
    controller.toggle('c1', message, '🎉')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(2)

    controller.toggle('c1', message, '❤️') // queued in settle under generation A

    // Advance sync to generation B (issue 4) and drop retired work
    sync.advanceGeneration(GEN_B)
    controller.resetHistory()

    // Queued settle from generation A must NOT dispatch
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS * 2)
    expect(api).toHaveBeenCalledTimes(2)

    // Delayed 200 OK from generation A must be fenced as stale and must NOT reset generation B or apply ACK
    delayedOk.resolve(okReaction({ operation_id: 'op-a1', member_id: 'me', emoji: '👍', present: true, history_generation: GEN }))
    await Promise.resolve()
    await Promise.resolve()
    expect(sync.observeHistoryResult).toHaveBeenCalledWith(
      { kind: 'success', generation: GEN },
      3,
      'current',
    )
    expect(sync.get().historyGeneration).toBe(GEN_B)
    expect(sync.applyReactionAck).not.toHaveBeenCalled()

    // Stale 409 history_generation_changed from generation A must NOT reset generation B
    const epochBefore = sync.get().historyEpoch
    delayed409.resolve({ ok: false, kind: 'http', status: 409, error: 'history_generation_changed' })
    await Promise.resolve()
    await Promise.resolve()
    expect(sync.observeHistoryResult).toHaveBeenCalledWith(
      { kind: 'failure', status: 409, error: 'history_generation_changed' },
      3,
      'current',
    )
    expect(sync.get().historyGeneration).toBe(GEN_B)
    expect(sync.get().historyEpoch).toBe(epochBefore)
    controller.close()
  })

  it('preserves Retry-After across retaps, reuses operation_id on lost responses and 5xx, and caps retry scheduling at 24h', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    let nowMs = 1_000_000
    let idSeq = 0
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 429, error: 'reaction_rate_limited', retryAfterMs: 5000 })
      .mockImplementationOnce(async (_ch, _msg, body) => okReaction(body))

    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      now: () => nowMs,
      newId: () => `op-${++idSeq}`,
    })

    // 1. Retapping during 429 Retry-After must NOT send after 300ms and must reuse op-1
    controller.toggle('c1', message, '👍')
    nowMs += REACTION_SETTLE_MS
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][2].operation_id).toBe('op-1')

    // User retaps off then back on during the 5000ms backoff
    nowMs += 100
    await vi.advanceTimersByTimeAsync(100)
    controller.toggle('c1', message, '👍') // off (matches confirmed)
    nowMs += 100
    await vi.advanceTimersByTimeAsync(100)
    controller.toggle('c1', message, '👍') // back on (same intent)

    // 300ms after retap is still before Retry-After (4800ms remaining) -> must NOT send yet
    nowMs += REACTION_SETTLE_MS
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)

    // Advance to just before Retry-After deadline
    nowMs += 4499
    await vi.advanceTimersByTimeAsync(4499)
    expect(api).toHaveBeenCalledTimes(1)

    // Reach Retry-After deadline -> sends reusing op-1
    nowMs += 1
    await vi.advanceTimersByTimeAsync(1)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][2].operation_id).toBe('op-1')
    controller.close()

    // 2. Lost response (network error without Retry-After) and 5xx preserve operation_id for same intent
    const sync2 = makeSync([makeMessage()])
    let idSeq2 = 0
    const lostApi = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 500 })
      .mockImplementationOnce(async (_ch, _msg, body) => okReaction(body))
    const cLost = createReactions(sync2, {
      api: lostApi,
      selfId: () => 'me',
      writesEnabled: true,
      newId: () => `lost-${++idSeq2}`,
    })
    cLost.toggle('c1', makeMessage(), '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(lostApi).toHaveBeenCalledTimes(1)
    expect(lostApi.mock.calls[0][2].operation_id).toBe('lost-1')

    // Retap same intent after lost response -> reuses lost-1
    cLost.toggle('c1', makeMessage(), '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(lostApi).toHaveBeenCalledTimes(2)
    expect(lostApi.mock.calls[1][2].operation_id).toBe('lost-1')

    // Retap same intent after 500 -> still reuses lost-1
    cLost.toggle('c1', makeMessage(), '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(lostApi).toHaveBeenCalledTimes(3)
    expect(lostApi.mock.calls[2][2].operation_id).toBe('lost-1')
    cLost.close()

    // 3. Retry-After that lands beyond 24h from firstAttemptAt must NOT schedule any retry
    const sync3 = makeSync([makeMessage()])
    let capNow = 10_000
    const capApi = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({
        ok: false,
        kind: 'http',
        status: 429,
        error: 'reaction_rate_limited',
        retryAfterMs: REACTION_OPERATION_TTL_MS + 1000,
      })
    const cCap = createReactions(sync3, {
      api: capApi,
      selfId: () => 'me',
      writesEnabled: true,
      now: () => capNow,
      newId: () => 'op-cap',
    })
    cCap.toggle('c1', makeMessage(), '👍')
    capNow += REACTION_SETTLE_MS
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(capApi).toHaveBeenCalledTimes(1)
    expect(cCap.errorFor('c1', 'm1')).toBe(REACTION_RETRY_EXPIRED_MESSAGE)
    expect(vi.getTimerCount()).toBe(0)
    cCap.close()
  })

  it('drops an ambiguous retap at the 24h boundary when its 300ms settle fires after expiry without sending a fresh operation_id', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    let idSeq = 0
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockImplementation(async (_ch, _msg, body) => okReaction(body))

    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      newId: () => `op-${++idSeq}`,
    })

    // Initial attempt fails ambiguously (lost response)
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][2].operation_id).toBe('op-1')

    // Retap 50ms before the 24h boundary; its 300ms settle will fire 250ms past expiry
    await vi.advanceTimersByTimeAsync(REACTION_OPERATION_TTL_MS - 50)
    controller.toggle('c1', message, '👍')
    expect(controller.displayReactions('c1', message)).toEqual([
      { emoji: '👍', count: 1, reactedByMe: true, pending: true },
    ])

    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(controller.displayReactions('c1', message)).toEqual([])
    expect(controller.errorFor('c1', 'm1')).toBe(REACTION_RETRY_EXPIRED_MESSAGE)

    // A tap after the drop is a new intent on current state (R3): it sends once, with a fresh operation_id
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][2].operation_id).toBe('op-2')
    controller.close()
  })

  it('keeps the 24h boundary drop for a straddling retap when another key flush prunes its operation first', async () => {
    const message = makeMessage()
    const other = makeMessage({ id: 'm2' })
    const sync = makeSync([message, other])
    let idSeq = 0
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockImplementation(async (_ch, _msg, body) => okReaction(body))
    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      newId: () => `op-${++idSeq}`,
    })

    // A: the first attempt is lost, so op-1 is kept for a retry
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api.mock.calls.map(c => c[2].operation_id)).toEqual(['op-1'])

    // B is tapped 200 ms and A retapped 50 ms before A's 24h boundary: B's settle fires 100 ms past it,
    // pruning A's expired operation from the shared map, and A's settle fires 150 ms after that
    await vi.advanceTimersByTimeAsync(REACTION_OPERATION_TTL_MS - 200)
    controller.toggle('c1', other, '🎉')
    await vi.advanceTimersByTimeAsync(150)
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS - 150)
    expect(api.mock.calls.map(c => [c[1], c[2].operation_id])).toEqual([['m1', 'op-1'], ['m2', 'op-2']])

    // A's straddling retap is dropped, not sent under a fresh operation_id
    await vi.advanceTimersByTimeAsync(150)
    expect(api).toHaveBeenCalledTimes(2)
    expect(controller.displayReactions('c1', message)).toEqual([])
    expect(controller.errorFor('c1', 'm1')).toBe(REACTION_RETRY_EXPIRED_MESSAGE)
    expect(controller.retainedCount()).toBe(0)

    // A later tap is a new intent and sends once with a fresh operation_id
    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api.mock.calls.map(c => [c[1], c[2].operation_id])).toEqual([['m1', 'op-1'], ['m2', 'op-2'], ['m1', 'op-3']])
    controller.close()
  })

  it('prunes ambiguous operations past 24 h and clears backoff on success, bounding retained state', async () => {
    const message = makeMessage()
    const other = makeMessage({ id: 'm2' })
    const sync = makeSync([message, other])
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockImplementation(async (_ch, _msg, body) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(controller.retainedCount()).toBe(1)

    // Activity on another Message after 24 h prunes the expired operation without a retap of the first
    await vi.advanceTimersByTimeAsync(REACTION_OPERATION_TTL_MS)
    controller.toggle('c1', other, '🎉')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(2)
    expect(controller.retainedCount()).toBe(0)
    controller.close()
  })

  it('enforces the 20-distinct-emoji limit locally while allowing joining an existing emoji', async () => {
    const allTwenty = reactionEmoji.slice(0, 20)
    const reactions = allTwenty.map(item => ({ emoji: item.emoji, count: 1 }))
    const message = makeMessage({ reactions, my_reactions: [] })
    const sync = makeSync([message])
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

    // Adding a 21st distinct emoji is refused locally with no request
    controller.toggle('c1', message, '🧪' as ReactionEmoji)
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS * 2)
    expect(api).not.toHaveBeenCalled()
    expect(controller.errorFor('c1', 'm1')).toBe(REACTION_LIMIT_MESSAGE)

    // Joining an existing emoji among the 20 is always allowed
    controller.toggle('c1', message, allTwenty[0].emoji)
    expect(controller.errorFor('c1', 'm1')).toBeNull()
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][2].emoji).toBe(allTwenty[0].emoji)
    expect(api.mock.calls[0][2].present).toBe(true)
    controller.close()
  })

  it('handles 409, 422, and 503 reaction_writes_disabled without retrying', async () => {
    const cases: Array<{ response: Result<ReactionResponse>; expectedSubstring: string; expectGenReset?: boolean }> = [
      { response: { ok: false, kind: 'http', status: 409, error: 'channel_archived' }, expectedSubstring: 'アーカイブ' },
      { response: { ok: false, kind: 'http', status: 409, error: 'message_deleted' }, expectedSubstring: '削除' },
      { response: { ok: false, kind: 'http', status: 409, error: 'dm_peer_deactivated' }, expectedSubstring: '無効化' },
      { response: { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' }, expectedSubstring: 'ダイレクトメッセージ' },
      { response: { ok: false, kind: 'http', status: 409, error: 'operation_conflict' }, expectedSubstring: '競合' },
      { response: { ok: false, kind: 'http', status: 409, error: 'history_generation_changed' }, expectedSubstring: '読み込み直して', expectGenReset: true },
      { response: { ok: false, kind: 'http', status: 422, error: 'reaction_limit' }, expectedSubstring: '20種類' },
      { response: { ok: false, kind: 'http', status: 422, error: 'emoji_unknown' }, expectedSubstring: '絵文字' },
      { response: { ok: false, kind: 'network', error: 'reaction_writes_disabled' }, expectedSubstring: REACTION_WRITES_DISABLED_MESSAGE },
    ]

    for (const tc of cases) {
      const message = makeMessage()
      const sync = makeSync([message])
      const api = vi.fn(async () => tc.response)
      const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

      controller.toggle('c1', message, '👍')
      await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
      expect(api).toHaveBeenCalledTimes(1)
      expect(controller.errorFor('c1', 'm1')).toContain(tc.expectedSubstring)
      expect(controller.displayReactions('c1', message)).toEqual([])
      if (tc.expectGenReset) {
        expect(sync.observeHistoryResult).toHaveBeenCalledWith(
          { kind: 'failure', status: 409, error: 'history_generation_changed' },
          3,
          'current',
        )
        expect(sync.get().historyEpoch).toBe(2)
      }

      // Confirm no automatic retry occurs
      await vi.advanceTimersByTimeAsync(10_000)
      expect(api).toHaveBeenCalledTimes(1)
      controller.close()
    }
  })

  it('retries 503 admission backoff when Retry-After is present', async () => {
    const message = makeMessage()
    const sync = makeSync([message])
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 1500 })
      .mockImplementationOnce(async (_ch, _msg, body) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true, newId: () => 'op-503' })

    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(controller.errorFor('c1', 'm1')).toBe(REACTION_RATE_LIMITED_MESSAGE)

    await vi.advanceTimersByTimeAsync(1500)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][2].operation_id).toBe('op-503')
    expect(controller.errorFor('c1', 'm1')).toBeNull()
    controller.close()
  })
})

describe('session-to-wasm Reaction ACK and reactor list lifecycle', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('merges a Reaction ACK into real wasm client-core state through createSession', async () => {
    const net = fakeNetwork()
    const baseMsg: Message = { ...record(1, 'c1'), id: 'm-1', sender: 'other', body: 'hello', reactions_version: 0, reactions: [], my_reactions: [] }
    net.pages.c1 = ok({
      history_generation: GEN,
      as_of_seq: 1,
      observed_seq: 1,
      messages: [baseMsg],
      has_more: false,
    })
    net.timelines.c1 = ok({
      authors: { identities: [] },
      history_generation: GEN,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: baseMsg }],
    })
    const reactionsApi = vi.fn(async (_ch: string, _msgId: string, body: ReactionRequest) =>
      okReaction(body, {
        message_id: 'm-1',
        observed_seq: 2,
        operation_event_seq: 2,
        reactions_version: 2,
        reactions: [{ emoji: '👍', count: 1 }],
        my_reactions: ['👍'],
      }),
    )

    const session = createSession({
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
      reactionWritesEnabled: true,
      reactionsApi,
      ...net.options('me'),
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: GEN, channels: [channel('c1', 'general')] }))
    await settle()
    net.subscribed('c1', 1)
    await settle()

    const before = session.sync.get().channels.c1?.messages.find(m => m.id === 'm-1')
    expect(before?.my_reactions).toEqual([])

    session.reactions.toggle('c1', before!, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    await settle()

    expect(reactionsApi).toHaveBeenCalledTimes(1)
    const after = session.sync.get().channels.c1?.messages.find(m => m.id === 'm-1')
    expect(after?.reactions_version).toBe(2)
    expect(after?.reactions).toEqual([{ emoji: '👍', count: 1 }])
    expect(after?.my_reactions).toEqual(['👍'])
    session.close()
  })

  it('closes open reactor list and aborts pending page on tombstone or channel access loss', async () => {
    const CH_ID = '00000000-0000-4000-8000-000000000001'
    const MSG_ID = '00000000-0000-4000-8000-000000000011'
    const net = fakeNetwork()
    const baseMsg: Message = {
      ...record(1, CH_ID),
      id: MSG_ID,
      sender: '00000000-0000-4000-8000-000000000003',
      body: 'hello',
      reactions_version: 1,
      reactions: [{ emoji: '👍' as ReactionEmoji, count: 1 }],
      my_reactions: [],
    }
    net.pages[CH_ID] = ok({
      history_generation: GEN,
      as_of_seq: 1,
      observed_seq: 1,
      messages: [baseMsg],
      has_more: false,
    })
    net.timelines[CH_ID] = ok({
      authors: { identities: [] },
      history_generation: GEN,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: baseMsg }],
    })
    const pendingPages: Array<ReturnType<typeof deferred<Result<ReactorPage>>>> = []
    const signals: Array<AbortSignal | undefined> = []
    const reactorListApi = vi.fn((_ch: string, _msgId: string, _emoji: ReactionEmoji, _cursor?: string, signal?: AbortSignal) => {
      const p = deferred<Result<ReactorPage>>()
      pendingPages.push(p)
      signals.push(signal)
      return p.promise
    })

    const session = createSession({
      selfId: '00000000-0000-4000-8000-000000000002',
      organizationId: 'org-1',
      onEnded: () => {},
      reactorListApi,
      ...net.options('00000000-0000-4000-8000-000000000002'),
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ history_generation: GEN, channels: [channel(CH_ID, 'general')] }))
    await settle()
    net.subscribed(CH_ID, 1)
    await settle()

    // 1. Live tombstone closes open reactor list and aborts pending page
    void session.reactorList.open(CH_ID, MSG_ID, '👍')
    expect(session.reactorList.get().open).toBe(true)
    expect(signals[0]?.aborted).toBe(false)

    net.socket.onEvent({
      type: 'message',
      kind: 'delete',
      seq: 2,
      message: {
        id: MSG_ID,
        client_message_id: baseMsg.client_message_id,
        channel_id: CH_ID,
        sender: baseMsg.sender,
        created_at: baseMsg.created_at,
        created_seq: 1,
        version: 2,
        history_generation: GEN,
        reply_root_id: null,
        reply_to: null,
        topic_id: null,
        deleted: true,
      },
    })
    await settle()
    expect(signals[0]?.aborted).toBe(true)
    expect(session.reactorList.get().open).toBe(false)
    pendingPages[0].resolve(ok({ members: [{ id: 'u1', name: 'Alice', deactivated: false }], next_cursor: null }))
    await settle()
    expect(session.reactorList.get().open).toBe(false)

    // 2. Channel access revoked -> dialog closes and pending request aborts
    void session.reactorList.open(CH_ID, 'other-msg', '👍')
    expect(session.reactorList.get().open).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    session.sync.channelAccess.revoke(CH_ID)
    expect(signals[1]?.aborted).toBe(true)
    expect(session.reactorList.get().open).toBe(false)
    pendingPages[1].resolve(ok({ members: [{ id: 'u1', name: 'Alice', deactivated: false }], next_cursor: null }))
    await settle()
    expect(session.reactorList.get().open).toBe(false)
    session.close()
  })
})

describe('createReactorList controller', () => {
  it('loads pages, supports cursor pagination, and handles errors', async () => {
    const api = vi.fn<(...args: [string, string, ReactionEmoji, string | undefined, AbortSignal | undefined]) => Promise<Result<ReactorPage>>>()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          members: [{ id: 'u1', name: 'Alice', deactivated: false }],
          next_cursor: 'u1',
        },
      })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          members: [{ id: 'u2', name: 'Bob', deactivated: true }],
          next_cursor: null,
        },
      })

    const list = createReactorList({ api })
    await list.open('c1', 'm1', '👍')
    expect(list.get()).toMatchObject({
      open: true,
      emoji: '👍',
      members: [{ id: 'u1', name: 'Alice', deactivated: false }],
      nextCursor: 'u1',
      loading: false,
      error: null,
    })

    await list.loadMore()
    expect(api).toHaveBeenLastCalledWith('c1', 'm1', '👍', 'u1', expect.any(AbortSignal))
    expect(list.get().members).toHaveLength(2)
    expect(list.get().nextCursor).toBeNull()

    list.close()
    expect(list.get().open).toBe(false)
    list.destroy()
  })

  it('clears members and suppresses pagination on terminal page-two failure', async () => {
    const api = vi.fn<(...args: [string, string, ReactionEmoji, string | undefined, AbortSignal | undefined]) => Promise<Result<ReactorPage>>>()
      .mockResolvedValueOnce({
        ok: true,
        data: {
          members: [{ id: 'u1', name: 'Alice', deactivated: false }],
          next_cursor: 'u1',
        },
      })
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'message_deleted' })

    const list = createReactorList({ api })
    await list.open('c1', 'm1', '👍')
    expect(list.get().members).toHaveLength(1)
    expect(list.get().nextCursor).toBe('u1')

    await list.loadMore()
    expect(list.get()).toMatchObject({
      open: true,
      members: [],
      nextCursor: null,
      loading: false,
      retryable: false,
    })
    expect(list.get().error).toContain('削除')

    // Neither loadMore nor retry should issue further requests
    await list.loadMore()
    await list.retry()
    expect(api).toHaveBeenCalledTimes(2)
    list.destroy()
  })

  it('aborts pending page fetch and ignores stale completion on close and retarget', async () => {
    const first = deferred<Result<ReactorPage>>()
    const second = deferred<Result<ReactorPage>>()
    const third = deferred<Result<ReactorPage>>()
    const signals: Array<AbortSignal | undefined> = []
    let call = 0
    const api = vi.fn((_ch: string, _msg: string, _emoji: ReactionEmoji, _cursor?: string, signal?: AbortSignal) => {
      signals.push(signal)
      call += 1
      return call === 1 ? first.promise : call === 2 ? second.promise : third.promise
    })

    const list = createReactorList({ api })

    // 1. Retarget while first fetch is pending
    const p1 = list.open('c1', 'm1', '👍')
    expect(signals[0]?.aborted).toBe(false)
    const p2 = list.open('c1', 'm2', '🎉')
    expect(signals[0]?.aborted).toBe(true)
    expect(signals[1]?.aborted).toBe(false)

    // Stale completion of first fetch must not overwrite state
    first.resolve(ok({ members: [{ id: 'stale', name: 'Stale', deactivated: false }], next_cursor: 'stale' }))
    await p1
    expect(list.get().emoji).toBe('🎉')
    expect(list.get().members).toEqual([])

    second.resolve(ok({ members: [{ id: 'fresh', name: 'Fresh', deactivated: false }], next_cursor: 'fresh' }))
    await p2
    expect(list.get().members).toEqual([{ id: 'fresh', name: 'Fresh', deactivated: false }])

    // 2. Close while page-two fetch is pending
    const p3 = list.loadMore()
    expect(signals[2]?.aborted).toBe(false)
    list.close()
    expect(signals[2]?.aborted).toBe(true)
    expect(list.get().open).toBe(false)

    third.resolve(ok({ members: [{ id: 'late', name: 'Late', deactivated: false }], next_cursor: null }))
    await p3
    expect(list.get().open).toBe(false)
    expect(list.get().members).toEqual([])
    list.destroy()
  })

  it('distinguishes retryable network errors from terminal 409 message_deleted', async () => {
    const api = vi.fn<(...args: [string, string, ReactionEmoji, string | undefined, AbortSignal | undefined]) => Promise<Result<ReactorPage>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce({ ok: true, data: { members: [{ id: 'u1', name: 'Alice', deactivated: false }], next_cursor: null } })
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'message_deleted' })

    const list = createReactorList({ api })
    await list.open('c1', 'm1', '👍')
    expect(list.get().retryable).toBe(true)
    expect(list.get().error).toContain('読み込めませんでした')

    await list.retry()
    expect(list.get().error).toBeNull()
    expect(list.get().members).toHaveLength(1)

    await list.open('c1', 'm2', '👍')
    expect(list.get().retryable).toBe(false)
    expect(list.get().error).toContain('削除')
    list.destroy()
  })
})
