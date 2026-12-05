import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Message, ReactionEmoji, ReactionRequest, ReactionResponse, ReactorPage, Result } from './api'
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

const GEN = '00000000-0000-4000-8000-000000000515'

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

function makeSync() {
  const observeHistoryGeneration = vi.fn<ReactionSync['observeHistoryGeneration']>()
  const applyReactionAck = vi.fn<ReactionSync['applyReactionAck']>(async () => {})
  return {
    get: () => ({
      historyGeneration: GEN,
      channels: {
        c1: {
          watched: true,
          state: 'ready',
          cursor: 1,
          messages: [],
          pending: [],
          versions: {},
          subscription: { id: 7, connection: 1 },
        } as never,
      },
    }),
    historyIssue: () => 3,
    observeHistoryGeneration,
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
    const sync = makeSync()
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    let idSeq = 0
    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      newId: () => `op-${++idSeq}`,
    })
    const message = makeMessage()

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
    const sync = makeSync()
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })
    const message = makeMessage({ reactions: [{ emoji: '👍', count: 2 }], my_reactions: ['👍'] })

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

  it('keeps at most one request in flight per (Message, emoji) and sends the final intent after completion', async () => {
    const sync = makeSync()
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
    const message = makeMessage()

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

  it('enforces the 20-distinct-emoji limit locally while allowing joining an existing emoji', async () => {
    const sync = makeSync()
    const api = vi.fn(async (_ch: string, _msg: string, body: ReactionRequest) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })

    const allTwenty = reactionEmoji.slice(0, 20)
    const reactions = allTwenty.map(item => ({ emoji: item.emoji, count: 1 }))
    const message = makeMessage({ reactions, my_reactions: [] })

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

  it('retries 429 with Retry-After reusing the same operation_id and drops after 24h', async () => {
    const sync = makeSync()
    let nowMs = 1_000_000
    let idSeq = 0
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 429, error: 'reaction_rate_limited', retryAfterMs: 2000 })
      .mockImplementationOnce(async (_ch, _msg, body) => okReaction(body))

    const controller = createReactions(sync, {
      api,
      selfId: () => 'me',
      writesEnabled: true,
      now: () => nowMs,
      newId: () => `op-${++idSeq}`,
    })
    const message = makeMessage()

    controller.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)
    expect(controller.errorFor('c1', 'm1')).toBe(REACTION_RATE_LIMITED_MESSAGE)

    await vi.advanceTimersByTimeAsync(1999)
    expect(api).toHaveBeenCalledTimes(1)

    nowMs += 2000
    await vi.advanceTimersByTimeAsync(1)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][2].operation_id).toBe('op-1')
    expect(controller.errorFor('c1', 'm1')).toBeNull()
    controller.close()

    // 24h expiry drops operation_id and stops retrying
    const expiredApi = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 429, error: 'reaction_rate_limited', retryAfterMs: 5000 })
    let expiredNow = 10_000
    const c2 = createReactions(sync, {
      api: expiredApi,
      selfId: () => 'me',
      writesEnabled: true,
      now: () => expiredNow,
      newId: () => 'op-expire',
    })
    c2.toggle('c1', message, '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(expiredApi).toHaveBeenCalledTimes(1)

    expiredNow += REACTION_OPERATION_TTL_MS
    await vi.advanceTimersByTimeAsync(5000)
    expect(expiredApi).toHaveBeenCalledTimes(1)
    expect(c2.errorFor('c1', 'm1')).toBe(REACTION_RETRY_EXPIRED_MESSAGE)
    c2.close()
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
      const sync = makeSync()
      const api = vi.fn(async () => tc.response)
      const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true })
      const message = makeMessage()

      controller.toggle('c1', message, '👍')
      await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
      expect(api).toHaveBeenCalledTimes(1)
      expect(controller.errorFor('c1', 'm1')).toContain(tc.expectedSubstring)
      expect(controller.displayReactions('c1', message)).toEqual([])
      if (tc.expectGenReset) expect(sync.observeHistoryGeneration).toHaveBeenCalledWith()

      // Confirm no automatic retry occurs
      await vi.advanceTimersByTimeAsync(10_000)
      expect(api).toHaveBeenCalledTimes(1)
      controller.close()
    }
  })

  it('retries 503 admission backoff when Retry-After is present', async () => {
    const sync = makeSync()
    const api = vi.fn<(...args: [string, string, ReactionRequest]) => Promise<Result<ReactionResponse>>>()
      .mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 1500 })
      .mockImplementationOnce(async (_ch, _msg, body) => okReaction(body))
    const controller = createReactions(sync, { api, selfId: () => 'me', writesEnabled: true, newId: () => 'op-503' })

    controller.toggle('c1', makeMessage(), '👍')
    await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
    expect(api).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(1500)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[1][2].operation_id).toBe('op-503')
    expect(controller.errorFor('c1', 'm1')).toBeNull()
    controller.close()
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
