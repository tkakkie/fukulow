import { describe, expect, it, vi } from 'vitest'
import type { Message, MessageMutationResponse, Result } from './api'
import { createMessageDelete, type MessageDeleteApi } from './message-delete'
import { createSync } from './sync'
import type { MessageMutationSync } from './message-edit'
import {
  MESSAGE_ALREADY_DELETED,
  MESSAGE_UPDATED_WHILE_DELETING,
} from './message-mutation-errors'
import type { AccessLifetime, SyncView } from './protocol-types'

function makeMessage(overrides: Partial<Message> = {}): Message {
  return {
    id: 'm1',
    client_message_id: 'cm1',
    channel_id: 'c1',
    sender: 'me',
    body: 'hello',
    created_seq: 1,
    version: 1,
    created_at: '2026-01-01T00:00:00Z',
    deleted: false,
    topic_id: null,
    reply_to: null,
    reply_root_id: null,
    mentions: [],
    history_generation: 'gen-1',
    ...overrides,
  }
}

function makeSync(initialMessages: Message[] = [makeMessage()]) {
  const listeners = new Set<() => void>()
  let state: Pick<SyncView, 'running' | 'organization' | 'historyGeneration' | 'historyEpoch' | 'channels'> = {
    running: true,
    organization: 'available',
    historyGeneration: 'gen-1',
    historyEpoch: 1,
    channels: {
      c1: {
        messages: [...initialMessages],
        pending: [],
        watched: true,
        state: 'ready',
        cursor: 1,
        hasOlder: false,
        loadingOlder: false,
        olderError: false,
        versionEpoch: 0,
        mutationSeq: 0,
        advancing: [],
      } as unknown as SyncView['channels'][string],
    },
  }
  const settled: Array<{ channel: string; messages: Message[] }> = []

  const sync: MessageMutationSync = {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    historyIssue: () => 1,
    observeHistoryResult: () => 'accepted',
    async settleHistory(channel, messages) {
      settled.push({ channel, messages })
      const ch = state.channels[channel]
      if (ch) {
        const next = ch.messages.map(x => {
          const found = messages.find(m => m.id === x.id)
          return found && found.version >= x.version ? found : x
        })
        state = { ...state, channels: { ...state.channels, [channel]: { ...ch, messages: next } } }
      }
      for (const l of [...listeners]) l()
    },
  }

  return {
    sync,
    settled,
    emitMessage(m: Message) {
      const ch = state.channels[m.channel_id]
      if (!ch) return
      const next = ch.messages.map(x => (x.id === m.id ? m : x))
      state = { ...state, channels: { ...state.channels, [m.channel_id]: { ...ch, messages: next } } }
      for (const l of [...listeners]) l()
    },
    bumpEpoch() {
      state = { ...state, historyEpoch: state.historyEpoch + 1 }
      for (const l of [...listeners]) l()
    },
  }
}

describe('createMessageDelete (#287)', () => {
  it('blocks open and confirm when writesEnabled is false (default)', async () => {
    const { sync } = makeSync()
    const api = vi.fn<MessageDeleteApi>()
    const ctrl = createMessageDelete(sync, { api })
    expect(ctrl.writesEnabled).toBe(false)
    expect(ctrl.open('c1', makeMessage(), 'Alice')).toBe(false)
    expect(ctrl.get()).toBeNull()
    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(api).not.toHaveBeenCalled()
  })

  it('prevents double-submit while busy and settles tombstone via sync', async () => {
    const { sync, settled } = makeSync()
    let resolveApi!: (r: Result<MessageMutationResponse>) => void
    const api = vi.fn<MessageDeleteApi>(() => new Promise(r => { resolveApi = r }))
    const ctrl = createMessageDelete(sync, { api, writesEnabled: true, newId: () => 'op-del-1' })

    expect(ctrl.open('c1', makeMessage({ version: 1 }), 'Alice')).toBe(true)
    const p1 = ctrl.confirm()
    const p2 = ctrl.confirm()
    expect(await p2).toEqual({ ok: false })
    expect(api).toHaveBeenCalledTimes(1)
    expect(api.mock.calls[0][2]).toMatchObject({ operation_id: 'op-del-1', expected_version: 1 })

    const tombstone = makeMessage({ version: 2, deleted: true, body: undefined, mentions: undefined })
    resolveApi({ ok: true, data: { operation_id: 'op-del-1', outcome_version: 2, outcome_deleted: true, message: tombstone } })
    expect(await p1).toEqual({ ok: true, channelId: 'c1', messageId: 'm1' })
    expect(ctrl.get()).toBeNull()
    expect(settled).toHaveLength(1)
    expect(settled[0].messages[0].deleted).toBe(true)
  })

  it('reuses operation_id on network/429 retry and mints a new id after 409 version_conflict', async () => {
    const { sync, emitMessage } = makeSync()
    let idSeq = 0
    const api = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          operation_id: 'op-2',
          outcome_version: 3,
          outcome_deleted: true,
          message: makeMessage({ version: 3, deleted: true, body: undefined }),
        },
      })

    const ctrl = createMessageDelete(sync, { api, writesEnabled: true, newId: () => `op-${++idSeq}` })
    ctrl.open('c1', makeMessage({ version: 1, body: 'v1' }), 'Alice')

    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(ctrl.get()?.error).toContain('通信状況')

    // Retry reuses op-1; server returns 409 version_conflict
    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(api.mock.calls[0][2].operation_id).toBe('op-1')
    expect(api.mock.calls[1][2].operation_id).toBe('op-1')
    expect(ctrl.get()?.versionConflict).toBe(true)
    expect(ctrl.get()?.error).toBe(MESSAGE_UPDATED_WHILE_DELETING)

    // Live event brings v2; dialog updates body and expected_version, asks again
    emitMessage(makeMessage({ version: 2, body: 'v2 body' }))
    expect(ctrl.get()?.body).toBe('v2 body')
    expect(ctrl.get()?.expectedVersion).toBe(2)

    expect(await ctrl.confirm()).toEqual({ ok: true, channelId: 'c1', messageId: 'm1' })
    expect(api.mock.calls[2][2]).toMatchObject({ operation_id: 'op-2', expected_version: 2 })
  })

  it('handles live deletion while dialog is open and 409 message_deleted', async () => {
    const { sync, emitMessage } = makeSync()
    const api = vi.fn<MessageDeleteApi>()
    const ctrl = createMessageDelete(sync, { api, writesEnabled: true })

    ctrl.open('c1', makeMessage({ version: 1 }), 'Alice')
    emitMessage(makeMessage({ version: 2, deleted: true, body: undefined }))
    expect(ctrl.get()?.alreadyDeleted).toBe(true)
    expect(ctrl.get()?.error).toBe(MESSAGE_ALREADY_DELETED)
    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(api).not.toHaveBeenCalled()
  })

  it('handles every delete error code with plain Japanese messages', async () => {
    const cases: Array<{ res: Result<MessageMutationResponse>; match: string }> = [
      { res: { ok: false, kind: 'http', status: 429, error: 'send_rate_limited' }, match: '混み合って' },
      { res: { ok: false, kind: 'network', retryAfterMs: 2000 }, match: 'しばらくしてから' },
      { res: { ok: false, kind: 'http', status: 403, error: 'delete_not_allowed' }, match: '権限がありません' },
      { res: { ok: false, kind: 'http', status: 404, error: 'channel not found' }, match: '利用できません' },
      { res: { ok: false, kind: 'http', status: 409, error: 'channel_archived' }, match: 'アーカイブ' },
      { res: { ok: false, kind: 'http', status: 409, error: 'message_deleted' }, match: 'すでに削除' },
      { res: { ok: false, kind: 'network' }, match: '通信状況' },
    ]
    for (const c of cases) {
      const { sync } = makeSync()
      const ctrl = createMessageDelete(sync, {
        api: vi.fn<MessageDeleteApi>().mockResolvedValueOnce(c.res),
        writesEnabled: true,
      })
      ctrl.open('c1', makeMessage(), 'Alice')
      expect(await ctrl.confirm()).toEqual({ ok: false })
      expect(ctrl.get()?.error).toContain(c.match)
      ctrl.close()
    }
  })

  it('ignores stale delete responses after teardown or epoch change', async () => {
    const { sync, settled, bumpEpoch } = makeSync()
    let lifetime: AccessLifetime = 'current'
    let resolveApi!: (r: Result<MessageMutationResponse>) => void
    const api = vi.fn<MessageDeleteApi>(() => new Promise(r => { resolveApi = r }))
    const ctrl = createMessageDelete(sync, { api, writesEnabled: true, accessLifetime: () => lifetime })

    ctrl.open('c1', makeMessage(), 'Alice')
    const p1 = ctrl.confirm()
    bumpEpoch()
    resolveApi({
      ok: true,
      data: { operation_id: 'op-1', outcome_version: 2, outcome_deleted: true, message: makeMessage({ version: 2, deleted: true }) },
    })
    expect(await p1).toEqual({ ok: false })
    expect(settled).toHaveLength(0)

    ctrl.open('c1', makeMessage(), 'Alice')
    const p2 = ctrl.confirm()
    lifetime = 'replaced_session'
    ctrl.close()
    resolveApi({
      ok: true,
      data: { operation_id: 'op-2', outcome_version: 2, outcome_deleted: true, message: makeMessage({ version: 2, deleted: true }) },
    })
    expect(await p2).toEqual({ ok: false })
    expect(settled).toHaveLength(0)
  })

  it('settles cleanly in both event-before-response and response-before-event orders', async () => {
    // Event-before-response
    const { sync: s1, emitMessage: emit1, settled: settled1 } = makeSync()
    let resolveApi!: (r: Result<MessageMutationResponse>) => void
    const api1 = vi.fn<MessageDeleteApi>(() => new Promise(r => { resolveApi = r }))
    const ctrl1 = createMessageDelete(s1, { api: api1, writesEnabled: true })
    ctrl1.open('c1', makeMessage(), 'Alice')
    const p1 = ctrl1.confirm()
    const tombstone = makeMessage({ version: 2, deleted: true, body: undefined, mentions: undefined })
    emit1(tombstone)
    resolveApi({ ok: true, data: { operation_id: 'op-1', outcome_version: 2, outcome_deleted: true, message: tombstone } })
    expect(await p1).toEqual({ ok: true, channelId: 'c1', messageId: 'm1' })
    expect(ctrl1.get()).toBeNull()
    expect(settled1).toHaveLength(1)
    ctrl1.close()

    // Response-before-event
    const { sync: s2, emitMessage: emit2, settled: settled2 } = makeSync()
    const api2 = vi.fn<MessageDeleteApi>(async () => ({
      ok: true,
      data: { operation_id: 'op-2', outcome_version: 2, outcome_deleted: true, message: tombstone },
    }))
    const ctrl2 = createMessageDelete(s2, { api: api2, writesEnabled: true })
    ctrl2.open('c1', makeMessage(), 'Alice')
    expect(await ctrl2.confirm()).toEqual({ ok: true, channelId: 'c1', messageId: 'm1' })
    emit2(tombstone)
    expect(ctrl2.get()).toBeNull()
    expect(settled2).toHaveLength(1)
    ctrl2.close()
  })

  it('drives Delete success and ordinary failure through the real Wasm sync core', async () => {
    const GEN = '00000000-0000-4000-8000-000000000001'
    const initial = makeMessage({ id: 'm1', created_seq: 1, version: 1, body: 'v1', history_generation: GEN })
    const tombstone = makeMessage({ id: 'm1', created_seq: 1, version: 2, deleted: true, body: undefined, mentions: undefined, history_generation: GEN })
    const sync = createSync({
      selfId: 'me',
      api: {
        listMessages: async () => ({
          ok: true,
          data: { messages: [initial], has_more: false, as_of_seq: 1, observed_seq: 1, history_generation: GEN },
        }),
        listChannelEvents: async () => ({
          ok: true,
          data: { events: [], has_more: false, as_of_seq: 1, history_generation: GEN },
        }),
        sendMessage: async () => ({ ok: false, kind: 'network' }),
      },
      connect: () => ({ send() {}, close() {} }),
    })
    await sync.start()
    await sync.watch('c1')

    const api = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 403, error: 'delete_not_allowed' })
      .mockResolvedValueOnce({
        ok: true,
        data: { operation_id: 'op-2', outcome_version: 2, outcome_deleted: true, message: tombstone },
      })

    const ctrl = createMessageDelete(sync, { api, writesEnabled: true })
    ctrl.open('c1', initial, 'Alice')

    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(ctrl.get()?.busy).toBe(false)
    expect(ctrl.get()?.error).toContain('権限がありません')

    expect(await ctrl.confirm()).toEqual({ ok: true, channelId: 'c1', messageId: 'm1' })
    expect(ctrl.get()).toBeNull()
    expect(sync.get().channels.c1?.messages.find(m => m.id === 'm1')?.deleted).toBe(true)

    ctrl.close()
    await sync.close()
  })

  it('fetches the current Message on version_conflict before allowing delete retry and blocks resending unseen versions', async () => {
    const { sync } = makeSync([makeMessage({ version: 1, body: 'v1', created_seq: 1 })])
    const fetchedV2 = makeMessage({ version: 2, body: 'updated v2', created_seq: 1 })
    const fetchMessage = vi.fn().mockResolvedValueOnce({ ok: true, data: fetchedV2 })
    const api = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
      .mockResolvedValueOnce({
        ok: true,
        data: { operation_id: 'op-2', outcome_version: 3, outcome_deleted: true, message: makeMessage({ version: 3, deleted: true, body: undefined }) },
      })

    const ctrl = createMessageDelete(sync, { api, fetchMessage, writesEnabled: true })
    ctrl.open('c1', makeMessage({ version: 1, body: 'v1', created_seq: 1 }), 'Alice')

    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(fetchMessage).toHaveBeenCalledWith('c1', 'm1', 1, 'gen-1', expect.any(Function))
    expect(ctrl.get()?.body).toBe('updated v2')
    expect(ctrl.get()?.expectedVersion).toBe(2)

    expect(await ctrl.confirm()).toEqual({ ok: true, channelId: 'c1', messageId: 'm1' })
    expect(api.mock.calls[1][2].expected_version).toBe(2)

    // If fetch fails, cannot resend stale version 1
    const api2 = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl2 = createMessageDelete(sync, {
      api: api2,
      fetchMessage: vi.fn().mockResolvedValueOnce({ ok: false, kind: 'network' }),
      writesEnabled: true,
    })
    ctrl2.open('c1', makeMessage({ version: 1, body: 'v1', created_seq: 1 }), 'Alice')
    expect(await ctrl2.confirm()).toEqual({ ok: false })
    expect(await ctrl2.confirm()).toEqual({ ok: false })
    expect(api2).toHaveBeenCalledTimes(1)
  })

  it('bounds stalled delete requests keeping operation_id, allows cancel while busy, and closes on channel switch during request', async () => {
    vi.useFakeTimers()
    try {
      const { sync } = makeSync()
      let idSeq = 0
      const api = vi.fn<MessageDeleteApi>(() => new Promise(() => {}))
      const ctrl = createMessageDelete(sync, {
        api,
        writesEnabled: true,
        requestTimeoutMs: 1000,
        newId: () => `op-${++idSeq}`,
      })
      ctrl.open('c1', makeMessage({ version: 1, body: 'v1' }), 'Alice')
      const p1 = ctrl.confirm()
      await vi.advanceTimersByTimeAsync(1000)
      expect(await p1).toEqual({ ok: false })
      expect(ctrl.get()?.busy).toBe(false)

      // Retry keeps same operation_id, and cancel works while busy
      const p2 = ctrl.confirm()
      expect(api.mock.calls[1][2].operation_id).toBe('op-1')
      expect(ctrl.cancel()).toBe(true)
      expect(ctrl.get()).toBeNull()
      expect(await p2).toEqual({ ok: false })

      // Switching channel during an in-flight delete closes the dialog and fences the request
      ctrl.open('c1', makeMessage({ version: 1, body: 'v1' }), 'Alice')
      const p3 = ctrl.confirm()
      ctrl.onNavigate('c2')
      expect(ctrl.get()).toBeNull()
      expect(await p3).toEqual({ ok: false })
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears the deleted body from state on delete event and blocks confirm when channel becomes archived', async () => {
    let archived = false
    const channelListeners = new Set<() => void>()
    const { sync, emitMessage } = makeSync()
    const api = vi.fn<MessageDeleteApi>()
    const ctrl = createMessageDelete(sync, {
      api,
      writesEnabled: true,
      isChannelArchived: () => archived,
      subscribeChannels: (l) => { channelListeners.add(l); return () => channelListeners.delete(l) },
    })

    ctrl.open('c1', makeMessage({ id: 'm1', version: 1, body: 'secret body' }), 'Alice')
    emitMessage(makeMessage({ id: 'm1', version: 2, deleted: true, body: undefined }))
    expect(ctrl.get()?.alreadyDeleted).toBe(true)
    expect(ctrl.get()?.body).toBe('')
    expect(ctrl.get()?.senderName).toBe('')
    ctrl.cancel()

    ctrl.open('c1', makeMessage({ id: 'm2', version: 1, body: 'live body' }), 'Alice')
    archived = true
    channelListeners.forEach(l => l())
    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(api).not.toHaveBeenCalled()
  })

  it('never lets a late conflict read overwrite a newer conflict or Delete or re-enable Confirm', async () => {
    // Case 1: newer Edit (v4) arrives while conflict read (v2) is in flight
    const { sync, emitMessage } = makeSync([makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 })])
    let resolveFetch!: (r: Result<Message>) => void
    const fetchMessage = vi.fn(() => new Promise<Result<Message>>(r => { resolveFetch = r }))
    const api = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl = createMessageDelete(sync, { api, fetchMessage, writesEnabled: true })
    ctrl.open('c1', makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 }), 'Alice')

    const pending = ctrl.confirm()
    await vi.waitFor(() => expect(fetchMessage).toHaveBeenCalledTimes(1))
    emitMessage(makeMessage({ id: 'm1', version: 4, body: 'newer v4', created_seq: 1 }))
    expect(ctrl.get()?.expectedVersion).toBe(4)
    expect(ctrl.get()?.body).toBe('newer v4')

    resolveFetch({ ok: true, data: makeMessage({ id: 'm1', version: 2, body: 'stale v2', created_seq: 1 }) })
    expect(await pending).toEqual({ ok: false })
    expect(ctrl.get()?.expectedVersion).toBe(4)
    expect(ctrl.get()?.body).toBe('newer v4')
    expect(ctrl.get()?.conflictUnresolved).toBe(false)

    // Case 2: Delete (v5) arrives while conflict read (v2) is in flight -> deleted is final, body stays cleared
    const { sync: sync2, emitMessage: emit2 } = makeSync([makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 })])
    let resolveFetch2!: (r: Result<Message>) => void
    const fetchMessage2 = vi.fn(() => new Promise<Result<Message>>(r => { resolveFetch2 = r }))
    const api2 = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl2 = createMessageDelete(sync2, { api: api2, fetchMessage: fetchMessage2, writesEnabled: true })
    ctrl2.open('c1', makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 }), 'Alice')

    const pending2 = ctrl2.confirm()
    await vi.waitFor(() => expect(fetchMessage2).toHaveBeenCalledTimes(1))
    emit2(makeMessage({ id: 'm1', version: 5, deleted: true, body: undefined, created_seq: 1 }))
    expect(ctrl2.get()?.alreadyDeleted).toBe(true)
    expect(ctrl2.get()?.body).toBe('')

    resolveFetch2({ ok: true, data: makeMessage({ id: 'm1', version: 2, body: 'stale v2', created_seq: 1 }) })
    expect(await pending2).toEqual({ ok: false })
    expect(ctrl2.get()?.alreadyDeleted).toBe(true)
    expect(ctrl2.get()?.body).toBe('')
    expect(await ctrl2.confirm()).toEqual({ ok: false })
    expect(api2).toHaveBeenCalledTimes(1)
  })

  it('processes a Delete tombstone and clears the preview body even after the Channel is archived', () => {
    let archived = false
    const channelListeners = new Set<() => void>()
    const { sync, emitMessage } = makeSync([makeMessage({ id: 'm1', version: 1, body: 'secret body' })])
    const ctrl = createMessageDelete(sync, {
      api: vi.fn<MessageDeleteApi>(),
      writesEnabled: true,
      isChannelArchived: () => archived,
      subscribeChannels: (l) => { channelListeners.add(l); return () => channelListeners.delete(l) },
    })

    ctrl.open('c1', makeMessage({ id: 'm1', version: 1, body: 'secret body' }), 'Alice')
    archived = true
    channelListeners.forEach(l => l())
    expect(ctrl.get()?.archived).toBe(true)

    emitMessage(makeMessage({ id: 'm1', version: 2, deleted: true, body: undefined }))
    expect(ctrl.get()?.alreadyDeleted).toBe(true)
    expect(ctrl.get()?.body).toBe('')
    expect(ctrl.get()?.senderName).toBe('')
  })

  it('clears preview body for a projection-only Reply known deleted by sync in non-archived, archived, and conflict-read paths', async () => {
    const replyMsg = makeMessage({ id: 'r1', version: 1, body: 'secret reply', created_seq: 10, reply_to: 'root1', reply_root_id: 'root1' })

    // Case 1: non-archived reconciliation when resolver no longer finds the Reply
    let knownDeleted = false
    const { sync, emitMessage } = makeSync([])
    sync.messageKnownDeleted = (_ch, id) => id === 'r1' && knownDeleted
    const api = vi.fn<MessageDeleteApi>()
    const ctrl = createMessageDelete(sync, {
      api,
      writesEnabled: true,
      resolveMessage: () => (knownDeleted ? undefined : replyMsg),
    })
    ctrl.open('c1', replyMsg, 'Alice')

    knownDeleted = true
    emitMessage(makeMessage({ id: 'unrelated', version: 1 }))
    expect(ctrl.get()?.alreadyDeleted).toBe(true)
    expect(ctrl.get()?.body).toBe('')
    expect(ctrl.get()?.senderName).toBe('')
    expect(await ctrl.confirm()).toEqual({ ok: false })
    expect(api).not.toHaveBeenCalled()

    // Case 2: archived branch reconciliation when resolver no longer finds the Reply
    let knownDeleted2 = false
    let archived = false
    const channelListeners = new Set<() => void>()
    const { sync: sync2, emitMessage: emit2 } = makeSync([])
    sync2.messageKnownDeleted = (_ch, id) => id === 'r1' && knownDeleted2
    const ctrl2 = createMessageDelete(sync2, {
      api: vi.fn<MessageDeleteApi>(),
      writesEnabled: true,
      isChannelArchived: () => archived,
      subscribeChannels: (l) => { channelListeners.add(l); return () => channelListeners.delete(l) },
      resolveMessage: () => (knownDeleted2 ? undefined : replyMsg),
    })
    ctrl2.open('c1', replyMsg, 'Alice')
    archived = true
    channelListeners.forEach(l => l())
    expect(ctrl2.get()?.archived).toBe(true)

    knownDeleted2 = true
    emit2(makeMessage({ id: 'unrelated', version: 1 }))
    expect(ctrl2.get()?.alreadyDeleted).toBe(true)
    expect(ctrl2.get()?.body).toBe('')
    expect(ctrl2.get()?.senderName).toBe('')

    // Case 3: conflict read completes with stale live v2 after sync marks r1 deleted
    let knownDeleted3 = false
    const { sync: sync3 } = makeSync([])
    sync3.messageKnownDeleted = (_ch, id) => id === 'r1' && knownDeleted3
    let resolveFetch!: (r: Result<Message>) => void
    const fetchMessage = vi.fn(() => new Promise<Result<Message>>(r => { resolveFetch = r }))
    const api3 = vi.fn<MessageDeleteApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl3 = createMessageDelete(sync3, {
      api: api3,
      fetchMessage,
      writesEnabled: true,
      resolveMessage: () => (knownDeleted3 ? undefined : replyMsg),
    })
    ctrl3.open('c1', replyMsg, 'Alice')

    const pending = ctrl3.confirm()
    await vi.waitFor(() => expect(fetchMessage).toHaveBeenCalledTimes(1))
    knownDeleted3 = true
    resolveFetch({ ok: true, data: makeMessage({ id: 'r1', version: 2, body: 'stale v2', created_seq: 10, reply_to: 'root1', reply_root_id: 'root1' }) })
    expect(await pending).toEqual({ ok: false })
    expect(ctrl3.get()?.alreadyDeleted).toBe(true)
    expect(ctrl3.get()?.body).toBe('')
    expect(ctrl3.get()?.senderName).toBe('')
    expect(await ctrl3.confirm()).toEqual({ ok: false })
    expect(api3).toHaveBeenCalledTimes(1)
  })
})
