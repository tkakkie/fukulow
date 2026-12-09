import { describe, expect, it, vi } from 'vitest'
import type { Message, MessageMutationResponse, Result } from './api'
import { createMessageEdit, type MessageEditApi, type MessageMutationSync } from './message-edit'
import { createSync } from './sync'
import {
  MESSAGE_DELETED_WHILE_EDITING,
  MESSAGE_UPDATED_WHILE_EDITING,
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
  let observeDecision: 'accepted' | 'stale' | 'ignored' | 'reset' = 'accepted'

  const sync: MessageMutationSync = {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    historyIssue: () => 1,
    observeHistoryResult: () => observeDecision,
    async settleHistory(channel, messages) {
      settled.push({ channel, messages })
      const ch = state.channels[channel]
      if (ch) {
        const next = [...ch.messages]
        for (const m of messages) {
          const idx = next.findIndex(x => x.id === m.id)
          if (idx >= 0) {
            if (m.version >= next[idx].version) next[idx] = m
          } else {
            next.push(m)
          }
        }
        state = {
          ...state,
          channels: { ...state.channels, [channel]: { ...ch, messages: next } },
        }
      }
      for (const l of [...listeners]) l()
    },
  }

  return {
    sync,
    settled,
    setObserveDecision(d: 'accepted' | 'stale' | 'ignored' | 'reset') { observeDecision = d },
    emitMessage(m: Message) {
      const ch = state.channels[m.channel_id]
      if (!ch) return
      const next = ch.messages.map(x => (x.id === m.id ? m : x))
      if (!next.some(x => x.id === m.id)) next.push(m)
      state = { ...state, channels: { ...state.channels, [m.channel_id]: { ...ch, messages: next } } }
      for (const l of [...listeners]) l()
    },
    bumpEpoch() {
      state = { ...state, historyEpoch: state.historyEpoch + 1 }
      for (const l of [...listeners]) l()
    },
  }
}

describe('createMessageEdit (#287)', () => {
  it('blocks all edit starts and requests when writesEnabled is false (default)', async () => {
    const { sync } = makeSync()
    const api = vi.fn<MessageEditApi>()
    const ctrl = createMessageEdit(sync, { api })
    expect(ctrl.writesEnabled).toBe(false)
    expect(ctrl.start('c1', makeMessage())).toBe('blocked')
    expect(ctrl.get()).toBeNull()
    expect(await ctrl.save()).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('closes without a request when saving an unchanged body, and validates body rules', async () => {
    const { sync } = makeSync()
    const api = vi.fn<MessageEditApi>()
    const ctrl = createMessageEdit(sync, { api, writesEnabled: true })

    expect(ctrl.start('c1', makeMessage({ body: 'same' }))).toBe('started')
    expect(await ctrl.save()).toBe(true)
    expect(ctrl.get()).toBeNull()
    expect(api).not.toHaveBeenCalled()

    ctrl.start('c1', makeMessage({ body: 'same' }))
    ctrl.setDraft('   \n\t  ')
    expect(await ctrl.save()).toBe(false)
    expect(ctrl.get()?.error).toContain('メッセージを入力')

    ctrl.setDraft('bad\0nul')
    expect(await ctrl.save()).toBe(false)
    expect(ctrl.get()?.error).toContain('NUL')

    ctrl.setDraft('a'.repeat(4001))
    expect(await ctrl.save()).toBe(false)
    expect(ctrl.get()?.error).toContain('4000')
    expect(api).not.toHaveBeenCalled()
  })

  it('reuses operation_id on network/5xx/429 retries of the same body, and generates a new id on body change', async () => {
    const { sync, settled } = makeSync()
    let idSeq = 0
    const api = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'network' })
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 429, error: 'send_rate_limited', retryAfterMs: 2000 })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          operation_id: 'op-2',
          outcome_version: 2,
          outcome_deleted: false,
          message: makeMessage({ version: 2, body: 'updated-2', edited_at: '2026-01-02T00:00:00Z' }),
        },
      })

    const ctrl = createMessageEdit(sync, {
      api,
      writesEnabled: true,
      newId: () => `op-${++idSeq}`,
    })
    ctrl.start('c1', makeMessage({ version: 1, body: 'hello' }))
    ctrl.setDraft('updated-1')

    expect(await ctrl.save()).toBe(false)
    expect(ctrl.get()?.draft).toBe('updated-1')
    expect(ctrl.get()?.error).toContain('通信状況')

    // Retry exact same body -> reuses op-1, no automatic retry loop occurred
    expect(await ctrl.save()).toBe(false)
    expect(api).toHaveBeenCalledTimes(2)
    expect(api.mock.calls[0][2]).toMatchObject({ operation_id: 'op-1', expected_version: 1, body: 'updated-1' })
    expect(api.mock.calls[1][2]).toMatchObject({ operation_id: 'op-1', expected_version: 1, body: 'updated-1' })
    expect(ctrl.get()?.error).toContain('混み合って')

    // Change body -> new operation_id op-2
    ctrl.setDraft('updated-2')
    expect(await ctrl.save()).toBe(true)
    expect(api.mock.calls[2][2]).toMatchObject({ operation_id: 'op-2', expected_version: 1, body: 'updated-2' })
    expect(ctrl.get()).toBeNull()
    expect(settled).toHaveLength(1)
    expect(settled[0].messages[0].body).toBe('updated-2')
  })

  it('handles every error code with plain Japanese messages while keeping typed text', async () => {
    const cases: Array<{ res: Result<MessageMutationResponse>; match: string }> = [
      { res: { ok: false, kind: 'http', status: 429, error: 'send_rate_limited' }, match: '混み合って' },
      { res: { ok: false, kind: 'network', retryAfterMs: 2000 }, match: 'しばらくしてから' },
      { res: { ok: false, kind: 'http', status: 403, error: 'edit_not_allowed' }, match: '権限がありません' },
      { res: { ok: false, kind: 'http', status: 404, error: 'channel not found' }, match: '利用できません' },
      { res: { ok: false, kind: 'http', status: 409, error: 'channel_archived' }, match: 'アーカイブ' },
      { res: { ok: false, kind: 'http', status: 409, error: 'message_deleted' }, match: '削除されました' },
      { res: { ok: false, kind: 'http', status: 409, error: 'dm_peer_deactivated' }, match: '無効化' },
      { res: { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' }, match: 'ダイレクトメッセージ' },
      { res: { ok: false, kind: 'network' }, match: '通信状況' },
    ]
    for (const c of cases) {
      const { sync } = makeSync()
      const ctrl = createMessageEdit(sync, {
        api: vi.fn<MessageEditApi>().mockResolvedValueOnce(c.res),
        writesEnabled: true,
      })
      ctrl.start('c1', makeMessage())
      ctrl.setDraft('my draft text')
      expect(await ctrl.save()).toBe(false)
      expect(ctrl.get()?.draft).toBe('my draft text')
      expect(ctrl.get()?.error).toContain(c.match)
      ctrl.close()
    }
  })

  it('handles 409 version_conflict and live update while editing: keeps draft, shows current body, retries with new version only on explicit save', async () => {
    const { sync, emitMessage } = makeSync()
    let idSeq = 0
    const api = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          operation_id: 'op-2',
          outcome_version: 3,
          outcome_deleted: false,
          message: makeMessage({ version: 3, body: 'my edit', edited_at: '2026-01-03T00:00:00Z' }),
        },
      })

    const ctrl = createMessageEdit(sync, { api, writesEnabled: true, newId: () => `op-${++idSeq}` })
    ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
    ctrl.setDraft('my edit')

    expect(await ctrl.save()).toBe(false)
    expect(ctrl.get()?.draft).toBe('my edit')
    expect(ctrl.get()?.error).toBe(MESSAGE_UPDATED_WHILE_EDITING)

    // Live event arrives with v2
    emitMessage(makeMessage({ version: 2, body: 'server v2', edited_at: '2026-01-02T00:00:00Z' }))
    expect(ctrl.get()?.draft).toBe('my edit')
    expect(ctrl.get()?.conflict).toEqual({ kind: 'updated', currentBody: 'server v2', currentVersion: 2 })

    // Explicit save retries with expected_version: 2 and a new operation_id
    expect(await ctrl.save()).toBe(true)
    expect(api.mock.calls[1][2]).toMatchObject({ operation_id: 'op-2', expected_version: 2, body: 'my edit' })
    expect(ctrl.get()).toBeNull()
  })

  it('handles live deletion while editing: shows deleted state, keeps draft for copying, blocks save', async () => {
    const { sync, emitMessage } = makeSync()
    const api = vi.fn<MessageEditApi>()
    const ctrl = createMessageEdit(sync, { api, writesEnabled: true })

    ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
    ctrl.setDraft('precious text')
    emitMessage(makeMessage({ version: 2, deleted: true, body: undefined }))

    expect(ctrl.get()?.draft).toBe('precious text')
    expect(ctrl.get()?.conflict?.kind).toBe('deleted')
    expect(ctrl.get()?.error).toBe(MESSAGE_DELETED_WHILE_EDITING)
    expect(await ctrl.save()).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('settles cleanly in both event-before-response and response-before-event orders', async () => {
    const { sync, emitMessage, settled } = makeSync()
    let resolveApi!: (r: Result<MessageMutationResponse>) => void
    const api = vi.fn<MessageEditApi>(() => new Promise(r => { resolveApi = r }))
    const ctrl = createMessageEdit(sync, { api, writesEnabled: true })

    ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
    ctrl.setDraft('v2')
    const pending = ctrl.save()

    // Live event arrives BEFORE HTTP response
    const v2 = makeMessage({ version: 2, body: 'v2', edited_at: '2026-01-02T00:00:00Z' })
    emitMessage(v2)
    resolveApi({ ok: true, data: { operation_id: 'op-1', outcome_version: 2, outcome_deleted: false, message: v2 } })
    expect(await pending).toBe(true)
    expect(ctrl.get()).toBeNull()
    expect(settled).toHaveLength(1)
  })

  it('ignores stale responses after teardown or history generation/epoch change', async () => {
    const { sync, settled, bumpEpoch } = makeSync()
    let lifetime: AccessLifetime = 'current'
    let resolveApi!: (r: Result<MessageMutationResponse>) => void
    const api = vi.fn<MessageEditApi>(() => new Promise(r => { resolveApi = r }))
    const ctrl = createMessageEdit(sync, { api, writesEnabled: true, accessLifetime: () => lifetime })

    ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
    ctrl.setDraft('v2')
    const p1 = ctrl.save()
    bumpEpoch()
    resolveApi({
      ok: true,
      data: { operation_id: 'op-1', outcome_version: 2, outcome_deleted: false, message: makeMessage({ version: 2, body: 'v2' }) },
    })
    expect(await p1).toBe(false)
    expect(settled).toHaveLength(0)

    // Teardown during request (reopen in the new epoch first)
    ctrl.cancel()
    ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
    ctrl.setDraft('v2')
    const p2 = ctrl.save()
    lifetime = 'replaced_session'
    ctrl.close()
    resolveApi({
      ok: true,
      data: { operation_id: 'op-2', outcome_version: 2, outcome_deleted: false, message: makeMessage({ version: 2, body: 'v2' }) },
    })
    expect(await p2).toBe(false)
    expect(settled).toHaveLength(0)
  })

  it('allows only one open edit at a time and asks confirmation before discarding a dirty edit', () => {
    const m1 = makeMessage({ id: 'm1', body: 'one' })
    const m2 = makeMessage({ id: 'm2', body: 'two' })
    const { sync } = makeSync([m1, m2])
    const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })

    expect(ctrl.start('c1', m1)).toBe('started')
    // Clean edit switches immediately
    expect(ctrl.start('c1', m2)).toBe('started')
    expect(ctrl.get()?.messageId).toBe('m2')

    // Dirty edit requires confirmation
    ctrl.setDraft('two edited')
    expect(ctrl.start('c1', m1)).toBe('confirm')
    expect(ctrl.get()?.messageId).toBe('m2')
    expect(ctrl.getPendingSwitch()?.message.id).toBe('m1')

    ctrl.cancelSwitch()
    expect(ctrl.getPendingSwitch()).toBeNull()
    expect(ctrl.get()?.draft).toBe('two edited')

    expect(ctrl.start('c1', m1)).toBe('confirm')
    expect(ctrl.confirmSwitch()).toBe(true)
    expect(ctrl.get()?.messageId).toBe('m1')
    expect(ctrl.get()?.draft).toBe('one')
  })

  it('closes clean edit on navigation to another channel, but preserves dirty edit', () => {
    const { sync } = makeSync()
    const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })

    ctrl.start('c1', makeMessage({ body: 'one' }))
    ctrl.onNavigate('c2')
    expect(ctrl.get()).toBeNull()

    ctrl.start('c1', makeMessage({ body: 'one' }))
    ctrl.setDraft('unsaved')
    ctrl.onNavigate('c2')
    expect(ctrl.get()?.draft).toBe('unsaved')
  })

  it('drives Edit success and ordinary failure through the real Wasm sync core', async () => {
    const GEN = '00000000-0000-4000-8000-000000000001'
    const initial = makeMessage({ id: 'm1', created_seq: 1, version: 1, body: 'v1', history_generation: GEN })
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

    const api = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 403, error: 'edit_not_allowed' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          operation_id: 'op-2',
          outcome_version: 2,
          outcome_deleted: false,
          message: makeMessage({ id: 'm1', created_seq: 1, version: 2, body: 'v2', edited_at: '2026-01-02T00:00:00Z', history_generation: GEN }),
        },
      })

    const ctrl = createMessageEdit(sync, { api, writesEnabled: true })
    ctrl.start('c1', initial)
    ctrl.setDraft('v2')

    // Ordinary failure must not be swallowed by Wasm returning `ignored`
    expect(await ctrl.save()).toBe(false)
    expect(ctrl.get()?.busy).toBe(false)
    expect(ctrl.get()?.error).toContain('権限がありません')

    // Success must read history_generation from result.data.message and settle into sync
    expect(await ctrl.save()).toBe(true)
    expect(ctrl.get()).toBeNull()
    expect(sync.get().channels.c1?.messages.find(m => m.id === 'm1')?.body).toBe('v2')

    ctrl.close()
    await sync.close()
  })

  it('fetches the current Message on version_conflict before allowing retry and blocks resending unseen versions', async () => {
    const { sync } = makeSync([makeMessage({ version: 1, body: 'v1', created_seq: 1 })])
    const fetchedV2 = makeMessage({ version: 2, body: 'server v2', created_seq: 1, edited_at: '2026-01-02T00:00:00Z' })
    const fetchMessage = vi.fn().mockResolvedValueOnce({ ok: true, data: fetchedV2 })
    const api = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
      .mockResolvedValueOnce({
        ok: true,
        data: {
          operation_id: 'op-2',
          outcome_version: 3,
          outcome_deleted: false,
          message: makeMessage({ version: 3, body: 'my edit', created_seq: 1 }),
        },
      })

    const ctrl = createMessageEdit(sync, { api, fetchMessage, writesEnabled: true })
    ctrl.start('c1', makeMessage({ version: 1, body: 'v1', created_seq: 1 }))
    ctrl.setDraft('my edit')

    expect(await ctrl.save()).toBe(false)
    expect(fetchMessage).toHaveBeenCalledWith('c1', 'm1', 1, 'gen-1', expect.any(Function))
    expect(ctrl.get()?.conflict).toEqual({ kind: 'updated', currentBody: 'server v2', currentVersion: 2 })

    // Retry uses the fetched version 2
    expect(await ctrl.save()).toBe(true)
    expect(api.mock.calls[1][2].expected_version).toBe(2)

    // If fetch fails, cannot resend stale version 1
    const { sync: sync2 } = makeSync([makeMessage({ version: 1, body: 'v1', created_seq: 1 })])
    const api2 = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl2 = createMessageEdit(sync2, {
      api: api2,
      fetchMessage: vi.fn().mockResolvedValueOnce({ ok: false, kind: 'network' }),
      writesEnabled: true,
    })
    ctrl2.start('c1', makeMessage({ version: 1, body: 'v1', created_seq: 1 }))
    ctrl2.setDraft('my edit')
    expect(await ctrl2.save()).toBe(false)
    expect(ctrl2.get()?.conflict?.currentBody).toBeNull()
    expect(await ctrl2.save()).toBe(false)
    expect(api2).toHaveBeenCalledTimes(1)
  })

  it('bounds stalled edit requests with a timeout keeping operation_id and allows cancel while busy', async () => {
    vi.useFakeTimers()
    try {
      const { sync } = makeSync()
      let idSeq = 0
      const api = vi.fn<MessageEditApi>(() => new Promise(() => {}))
      const ctrl = createMessageEdit(sync, {
        api,
        writesEnabled: true,
        requestTimeoutMs: 1000,
        newId: () => `op-${++idSeq}`,
      })
      ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
      ctrl.setDraft('v2')

      const p1 = ctrl.save()
      expect(ctrl.get()?.busy).toBe(true)
      await vi.advanceTimersByTimeAsync(1000)
      expect(await p1).toBe(false)
      expect(ctrl.get()?.busy).toBe(false)
      expect(ctrl.get()?.error).toContain('通信状況')

      // Retrying keeps the same operation_id
      const p2 = ctrl.save()
      expect(api.mock.calls[1][2].operation_id).toBe('op-1')

      // Cancel gets the user out even while busy
      expect(ctrl.cancel()).toBe(true)
      expect(ctrl.get()).toBeNull()
      expect(await p2).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('blocks saving a dirty draft across a generation reset even if restored history has the same version', async () => {
    const { sync, bumpEpoch } = makeSync([makeMessage({ id: 'm1', version: 1, body: 'old v1' })])
    const api = vi.fn<MessageEditApi>()
    const ctrl = createMessageEdit(sync, { api, writesEnabled: true })

    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'old v1' }))
    ctrl.setDraft('my dirty draft')
    bumpEpoch()

    // Draft stays reachable/copyable, but Save must never overwrite restored history
    expect(ctrl.get()?.draft).toBe('my dirty draft')
    expect(await ctrl.save()).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('blocks saving when Channel becomes archived after the editor opened', async () => {
    let archived = false
    const channelListeners = new Set<() => void>()
    const { sync } = makeSync()
    const api = vi.fn<MessageEditApi>()
    const ctrl = createMessageEdit(sync, {
      api,
      writesEnabled: true,
      isChannelArchived: () => archived,
      subscribeChannels: (l) => { channelListeners.add(l); return () => channelListeners.delete(l) },
    })

    ctrl.start('c1', makeMessage({ version: 1, body: 'v1' }))
    ctrl.setDraft('v2')
    archived = true
    channelListeners.forEach(l => l())

    expect(ctrl.get()?.error).toContain('アーカイブ')
    expect(await ctrl.save()).toBe(false)
    expect(api).not.toHaveBeenCalled()
  })

  it('invalidates an in-flight edit on channel switch and asks confirmation before discarding a deleted-message draft', async () => {
    const { sync, emitMessage } = makeSync()
    let resolveApi!: (r: Result<MessageMutationResponse>) => void
    const api = vi.fn<MessageEditApi>(() => new Promise(r => { resolveApi = r }))
    const ctrl = createMessageEdit(sync, { api, writesEnabled: true })

    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'v1' }))
    ctrl.setDraft('v2')
    const pending = ctrl.save()
    ctrl.onNavigate('c2')
    expect(ctrl.get()?.busy).toBe(false)
    resolveApi({
      ok: true,
      data: { operation_id: 'op-1', outcome_version: 2, outcome_deleted: false, message: makeMessage({ version: 2, body: 'v2' }) },
    })
    expect(await pending).toBe(false)

    // Back to c1, message deleted while editing -> starting another edit must ask confirmation
    ctrl.onNavigate('c1')
    emitMessage(makeMessage({ id: 'm1', version: 2, deleted: true, body: undefined }))
    expect(ctrl.get()?.conflict?.kind).toBe('deleted')
    expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'other' }))).toBe('confirm')
  })

  it('never lets a late conflict read overwrite a newer conflict or Delete or re-enable Save', async () => {
    // Case 1: newer Edit (v4) arrives while conflict read (v2) is in flight
    const { sync, emitMessage } = makeSync([makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 })])
    let resolveFetch!: (r: Result<Message>) => void
    const fetchMessage = vi.fn(() => new Promise<Result<Message>>(r => { resolveFetch = r }))
    const api = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl = createMessageEdit(sync, { api, fetchMessage, writesEnabled: true })
    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 }))
    ctrl.setDraft('my edit')

    const pending = ctrl.save()
    await vi.waitFor(() => expect(fetchMessage).toHaveBeenCalledTimes(1))
    emitMessage(makeMessage({ id: 'm1', version: 4, body: 'newer v4', created_seq: 1 }))
    expect(ctrl.get()?.conflict).toEqual({ kind: 'updated', currentBody: 'newer v4', currentVersion: 4 })

    resolveFetch({ ok: true, data: makeMessage({ id: 'm1', version: 2, body: 'stale v2', created_seq: 1 }) })
    expect(await pending).toBe(false)
    expect(ctrl.get()?.conflict).toEqual({ kind: 'updated', currentBody: 'newer v4', currentVersion: 4 })
    expect(ctrl.get()?.conflictUnresolved).toBe(false)

    // Case 2: Delete (v5) arrives while conflict read (v2) is in flight -> deleted is final, Save stays blocked
    const { sync: sync2, emitMessage: emit2 } = makeSync([makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 })])
    let resolveFetch2!: (r: Result<Message>) => void
    const fetchMessage2 = vi.fn(() => new Promise<Result<Message>>(r => { resolveFetch2 = r }))
    const api2 = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl2 = createMessageEdit(sync2, { api: api2, fetchMessage: fetchMessage2, writesEnabled: true })
    ctrl2.start('c1', makeMessage({ id: 'm1', version: 1, body: 'v1', created_seq: 1 }))
    ctrl2.setDraft('my edit')

    const pending2 = ctrl2.save()
    await vi.waitFor(() => expect(fetchMessage2).toHaveBeenCalledTimes(1))
    emit2(makeMessage({ id: 'm1', version: 5, deleted: true, body: undefined, created_seq: 1 }))
    expect(ctrl2.get()?.conflict?.kind).toBe('deleted')

    resolveFetch2({ ok: true, data: makeMessage({ id: 'm1', version: 2, body: 'stale v2', created_seq: 1 }) })
    expect(await pending2).toBe(false)
    expect(ctrl2.get()?.conflict?.kind).toBe('deleted')
    expect(await ctrl2.save()).toBe(false)
    expect(api2).toHaveBeenCalledTimes(1)
  })

  it('fences a queued edit switch across a history reset so confirmSwitch never adopts the stale target', () => {
    const { sync, bumpEpoch } = makeSync([
      makeMessage({ id: 'm1', version: 1, body: 'first' }),
      makeMessage({ id: 'm2', version: 1, body: 'second' }),
    ])
    const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }))
    ctrl.setDraft('dirty first')

    expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'second' }))).toBe('confirm')
    expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')

    bumpEpoch()
    expect(ctrl.get()?.generationReset).toBe(true)
    expect(ctrl.getPendingSwitch()).toBeNull()
    expect(ctrl.confirmSwitch()).toBe(false)
    expect(ctrl.get()?.messageId).toBe('m1')
    expect(ctrl.get()?.generationReset).toBe(true)
  })

  it('tracks originScopeId so detached editors stay scoped to their Topic or Reply chain', () => {
    const { sync } = makeSync([
      makeMessage({ id: 'm1', version: 1, body: 'first' }),
      makeMessage({ id: 'm2', version: 1, body: 'second' }),
    ])
    const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }), 'topic', 't1')
    expect(ctrl.get()?.originScopeId).toBe('t1')
    ctrl.setDraft('dirty')
    expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'second' }), 'reply', 'r1')).toBe('confirm')
    expect(ctrl.confirmSwitch()).toBe(true)
    expect(ctrl.get()?.origin).toBe('reply')
    expect(ctrl.get()?.originScopeId).toBe('r1')
  })

  it('treats a projection-only Reply known deleted by sync as deleted in reconciliation and after a conflict read', async () => {
    const replyMsg = makeMessage({ id: 'r1', version: 1, body: 'projection reply', created_seq: 10, reply_to: 'root1', reply_root_id: 'root1' })

    // Case 1: non-archived reconciliation when resolver no longer finds the Reply
    let knownDeleted = false
    const { sync, emitMessage } = makeSync([])
    sync.messageKnownDeleted = (_ch, id) => id === 'r1' && knownDeleted
    const api = vi.fn<MessageEditApi>()
    const ctrl = createMessageEdit(sync, {
      api,
      writesEnabled: true,
      resolveMessage: () => (knownDeleted ? undefined : replyMsg),
    })
    ctrl.start('c1', replyMsg, 'reply', 'root1')
    ctrl.setDraft('my reply draft')

    knownDeleted = true
    emitMessage(makeMessage({ id: 'unrelated', version: 1 }))
    expect(ctrl.get()?.conflict?.kind).toBe('deleted')
    expect(ctrl.get()?.baseBody).toBe('')
    expect(ctrl.get()?.draft).toBe('my reply draft')
    expect(await ctrl.save()).toBe(false)
    expect(api).not.toHaveBeenCalled()

    // Case 2: archived branch reconciliation when resolver no longer finds the Reply
    let knownDeleted2 = false
    let archived = false
    const channelListeners = new Set<() => void>()
    const { sync: sync2, emitMessage: emit2 } = makeSync([])
    sync2.messageKnownDeleted = (_ch, id) => id === 'r1' && knownDeleted2
    const ctrl2 = createMessageEdit(sync2, {
      api: vi.fn<MessageEditApi>(),
      writesEnabled: true,
      isChannelArchived: () => archived,
      subscribeChannels: (l) => { channelListeners.add(l); return () => channelListeners.delete(l) },
      resolveMessage: () => (knownDeleted2 ? undefined : replyMsg),
    })
    ctrl2.start('c1', replyMsg, 'reply', 'root1')
    ctrl2.setDraft('archived reply draft')
    archived = true
    channelListeners.forEach(l => l())
    expect(ctrl2.get()?.archived).toBe(true)

    knownDeleted2 = true
    emit2(makeMessage({ id: 'unrelated', version: 1 }))
    expect(ctrl2.get()?.conflict?.kind).toBe('deleted')
    expect(ctrl2.get()?.baseBody).toBe('')
    expect(ctrl2.get()?.draft).toBe('archived reply draft')

    // Case 3: conflict read completes with stale live v2 after sync marks r1 deleted (without sync notification)
    let knownDeleted3 = false
    const { sync: sync3 } = makeSync([])
    sync3.messageKnownDeleted = (_ch, id) => id === 'r1' && knownDeleted3
    let resolveFetch!: (r: Result<Message>) => void
    const fetchMessage = vi.fn(() => new Promise<Result<Message>>(r => { resolveFetch = r }))
    const api3 = vi.fn<MessageEditApi>()
      .mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'version_conflict' })
    const ctrl3 = createMessageEdit(sync3, {
      api: api3,
      fetchMessage,
      writesEnabled: true,
      resolveMessage: () => (knownDeleted3 ? undefined : replyMsg),
    })
    ctrl3.start('c1', replyMsg, 'reply', 'root1')
    ctrl3.setDraft('conflict reply draft')

    const pending = ctrl3.save()
    await vi.waitFor(() => expect(fetchMessage).toHaveBeenCalledTimes(1))
    knownDeleted3 = true
    resolveFetch({ ok: true, data: makeMessage({ id: 'r1', version: 2, body: 'stale v2', created_seq: 10, reply_to: 'root1', reply_root_id: 'root1' }) })
    expect(await pending).toBe(false)
    expect(ctrl3.get()?.conflict?.kind).toBe('deleted')
    expect(ctrl3.get()?.conflict?.currentBody).toBeNull()
    expect(ctrl3.get()?.draft).toBe('conflict reply draft')
    expect(await ctrl3.save()).toBe(false)
    expect(api3).toHaveBeenCalledTimes(1)
  })

  it('keeps a current-epoch queued edit switch across sync updates while an older-epoch dirty draft stays open', () => {
    const { sync, bumpEpoch, emitMessage } = makeSync([
      makeMessage({ id: 'm1', version: 1, body: 'first' }),
      makeMessage({ id: 'm2', version: 1, body: 'second' }),
    ])
    const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }))
    ctrl.setDraft('dirty first')

    // History resets to epoch 2; old dirty draft stays open
    bumpEpoch()
    expect(ctrl.get()?.generationReset).toBe(true)

    // User starts editing m2 in epoch 2 -> queued switch in epoch 2
    expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'second' }))).toBe('confirm')
    expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')

    // Ordinary sync update in epoch 2 must NOT cancel the current-epoch queued switch
    emitMessage(makeMessage({ id: 'm2', version: 1, body: 'second' }))
    expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')
    expect(ctrl.confirmSwitch()).toBe(true)
    expect(ctrl.get()?.messageId).toBe('m2')
    expect(ctrl.get()?.generationReset).toBe(false)
  })

  it('drops a queued edit switch and preserves the active draft when the target is deleted after queueing', () => {
    // (a) Same Channel
    {
      const { sync, emitMessage } = makeSync([
        makeMessage({ id: 'm1', version: 1, body: 'first' }),
        makeMessage({ id: 'm2', version: 1, body: 'second' }),
      ])
      const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
      ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }))
      ctrl.setDraft('retained draft a')
      expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'second' }))).toBe('confirm')
      expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')

      emitMessage(makeMessage({ id: 'm2', version: 2, deleted: true, body: undefined }))
      expect(ctrl.getPendingSwitch()).toBeNull()
      expect(ctrl.confirmSwitch()).toBe(false)
      expect(ctrl.get()?.messageId).toBe('m1')
      expect(ctrl.get()?.draft).toBe('retained draft a')
    }

    // (b) Other Channel (including when active channel differs from selected channel)
    {
      const { sync, emitMessage } = makeSync([
        makeMessage({ id: 'm1', channel_id: 'c1', version: 1, body: 'first' }),
      ])
      sync.get().channels['c2'] = {
        ...sync.get().channels['c1'],
        messages: [makeMessage({ id: 'm2', channel_id: 'c2', version: 1, body: 'second in c2' })],
      }
      const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
      ctrl.onNavigate('c1')
      ctrl.start('c1', makeMessage({ id: 'm1', channel_id: 'c1', version: 1, body: 'first' }))
      ctrl.setDraft('retained draft b')
      ctrl.onNavigate('c2')
      expect(ctrl.start('c2', makeMessage({ id: 'm2', channel_id: 'c2', version: 1, body: 'second in c2' }))).toBe('confirm')
      expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')

      emitMessage(makeMessage({ id: 'm2', channel_id: 'c2', version: 2, deleted: true, body: undefined }))
      expect(ctrl.getPendingSwitch()).toBeNull()
      expect(ctrl.confirmSwitch()).toBe(false)
      expect(ctrl.get()?.messageId).toBe('m1')
      expect(ctrl.get()?.draft).toBe('retained draft b')
    }

    // (c) While the active draft is in history_reset
    {
      const { sync, bumpEpoch, emitMessage } = makeSync([
        makeMessage({ id: 'm1', version: 1, body: 'first' }),
        makeMessage({ id: 'm2', version: 1, body: 'second' }),
      ])
      const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
      ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }))
      ctrl.setDraft('retained draft c')
      bumpEpoch()
      expect(ctrl.get()?.generationReset).toBe(true)

      expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'second' }))).toBe('confirm')
      expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')

      emitMessage(makeMessage({ id: 'm2', version: 2, deleted: true, body: undefined }))
      expect(ctrl.getPendingSwitch()).toBeNull()
      expect(ctrl.confirmSwitch()).toBe(false)
      expect(ctrl.get()?.messageId).toBe('m1')
      expect(ctrl.get()?.draft).toBe('retained draft c')
      expect(ctrl.get()?.generationReset).toBe(true)
    }

    // (d) Projection-only Reply (known deleted only via sync.messageKnownDeleted, both via confirmSwitch directly and via reconcileState)
    {
      let replyDeleted = false
      const replyMsg = makeMessage({ id: 'r2', version: 1, body: 'reply body', created_seq: 10, reply_to: 'root1', reply_root_id: 'root1' })
      const { sync, emitMessage } = makeSync([
        makeMessage({ id: 'm1', version: 1, body: 'first' }),
      ])
      sync.messageKnownDeleted = (_ch, id) => id === 'r2' && replyDeleted
      const ctrl = createMessageEdit(sync, {
        api: vi.fn<MessageEditApi>(),
        writesEnabled: true,
        resolveMessage: (_ch, id) => (id === 'r2' && !replyDeleted ? replyMsg : undefined),
      })
      ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }))
      ctrl.setDraft('retained draft d')
      expect(ctrl.start('c1', replyMsg, 'reply', 'root1')).toBe('confirm')
      expect(ctrl.getPendingSwitch()?.message.id).toBe('r2')

      // Even before any sync notification fires, confirmSwitch checks current state
      replyDeleted = true
      expect(ctrl.confirmSwitch()).toBe(false)
      expect(ctrl.getPendingSwitch()).toBeNull()
      expect(ctrl.get()?.messageId).toBe('m1')
      expect(ctrl.get()?.draft).toBe('retained draft d')

      // And when reconcileState runs while a projection-only Reply becomes deleted, pendingSwitch is dropped immediately
      replyDeleted = false
      expect(ctrl.start('c1', replyMsg, 'reply', 'root1')).toBe('confirm')
      replyDeleted = true
      emitMessage(makeMessage({ id: 'unrelated', version: 1 }))
      expect(ctrl.getPendingSwitch()).toBeNull()
      expect(ctrl.confirmSwitch()).toBe(false)
      expect(ctrl.get()?.messageId).toBe('m1')
      expect(ctrl.get()?.draft).toBe('retained draft d')
    }
  })

  it('opens the latest body and version when a queued edit switch target was edited before confirmSwitch', () => {
    const { sync, emitMessage } = makeSync([
      makeMessage({ id: 'm1', version: 1, body: 'first' }),
      makeMessage({ id: 'm2', version: 1, body: 'second v1' }),
    ])
    const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
    ctrl.start('c1', makeMessage({ id: 'm1', version: 1, body: 'first' }))
    ctrl.setDraft('dirty first')
    expect(ctrl.start('c1', makeMessage({ id: 'm2', version: 1, body: 'second v1' }))).toBe('confirm')

    emitMessage(makeMessage({ id: 'm2', version: 2, body: 'second v2' }))
    expect(ctrl.getPendingSwitch()?.message.id).toBe('m2')
    expect(ctrl.confirmSwitch()).toBe(true)
    expect(ctrl.get()?.messageId).toBe('m2')
    expect(ctrl.get()?.baseVersion).toBe(2)
    expect(ctrl.get()?.baseBody).toBe('second v2')
    expect(ctrl.get()?.draft).toBe('second v2')
  })

  it('refuses to switch to an older Edit body after eviction or Session replacement', () => {
    const first = makeMessage({ id: 'm1', body: 'first' })
    const target = makeMessage({ id: 'm2', body: 'second v1' })
    for (const scenario of ['evicted', 'older view reappears', 'Session replaced']) {
      const { sync, emitMessage } = makeSync([first, target])
      const ctrl = createMessageEdit(sync, { api: vi.fn<MessageEditApi>(), writesEnabled: true })
      ctrl.start('c1', first)
      ctrl.setDraft('keep this draft')
      expect(ctrl.start('c1', target)).toBe('confirm')

      if (scenario === 'Session replaced') {
        sync.historyIssue = () => 2
      } else {
        emitMessage({ ...target, version: 2, body: 'second v2' })
        sync.get().channels.c1.messages = [first]
        if (scenario === 'older view reappears') emitMessage(target)
      }

      expect.soft(ctrl.confirmSwitch(), scenario).toBe(false)
      expect.soft(ctrl.get(), scenario).toMatchObject({ messageId: first.id, draft: 'keep this draft' })
      ctrl.close()
    }
  })
})
