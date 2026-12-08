import { describe, expect, it, vi } from 'vitest'
import type { Message, MessageMutationResponse, Result } from './api'
import { createMessageDelete, type MessageDeleteApi } from './message-delete'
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
})
