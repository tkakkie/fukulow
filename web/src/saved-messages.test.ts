import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Channel, Message, Result, SavedMessage, SavedMessageIds, SavedMessagePage, SavedMessagesRemoved, TopicSummaryResponse } from './api'
import { buildPaletteItems } from './command-palette'
import { IME_COMPOSING_KEY_CODE, shouldToggleSaveFromRowKey } from './composer-keys'
import { getShortcutGroups } from './keymap-format'
import { matchMessageRowShortcut } from './keymap-match'
import { createNavigation, type NavigationBrowser } from './navigation'
import { parseNavigation, serializeNavigation } from './navigation-url'
import {
  createSavedMessages,
  formatClearedUnavailableNotice,
  SAVED_DELETED_MESSAGE,
  SAVED_LIMIT_MESSAGE,
  SAVED_LIST_LOAD_FAILURE_MESSAGE,
  SAVED_LOAD_MORE_FAILURE_MESSAGE,
  SAVED_LOCK_CONTENTION_MESSAGE,
  SAVED_NOT_FOUND_MESSAGE,
  SAVED_SAVE_FAILURE_MESSAGE,
  type AfterPaintScheduler,
  type SavedMessagesApi,
} from './saved-messages'
import { createSession } from './session'

function ok<T>(data: T): Result<T> {
  return { ok: true, data }
}

function makeMessage(id: string, channelId = 'ch-1', overrides: Partial<Message> = {}): Message {
  return {
    id,
    channel_id: channelId,
    client_message_id: `cm-${id}`,
    history_generation: '00000000-0000-4000-8000-000000000515',
    sender: 'user-1',
    body: `body-${id}`,
    created_at: '2026-12-11T00:00:00Z',
    created_seq: 1,
    version: 1,
    topic_id: null,
    reply_root_id: null,
    reply_to: null,
    deleted: false,
    mentions: [],
    reactions: [],
    ...overrides,
  }
}

function makeSavedItem(id: string, channelId = 'ch-1', savedAt = '2026-12-11T01:00:00Z'): SavedMessage {
  return {
    saved_at: savedAt,
    channel_kind: 'channel',
    message: makeMessage(id, channelId),
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(r => { resolve = r })
  return { promise, resolve }
}

const immediatePaint: AfterPaintScheduler = (cb) => {
  cb()
  return () => {}
}

type FakeSavedMessagesApi = {
  save: ReturnType<typeof vi.fn<SavedMessagesApi['save']>>
  unsave: ReturnType<typeof vi.fn<SavedMessagesApi['unsave']>>
  list: ReturnType<typeof vi.fn<SavedMessagesApi['list']>>
  listIds: ReturnType<typeof vi.fn<SavedMessagesApi['listIds']>>
  clearUnavailable: ReturnType<typeof vi.fn<SavedMessagesApi['clearUnavailable']>>
  getChannel?: ReturnType<typeof vi.fn<NonNullable<SavedMessagesApi['getChannel']>>>
  getTopicSummary?: ReturnType<typeof vi.fn<NonNullable<SavedMessagesApi['getTopicSummary']>>>
}

function makeFakeApi(overrides: Partial<FakeSavedMessagesApi> = {}): FakeSavedMessagesApi {
  return {
    save: vi.fn<SavedMessagesApi['save']>(async () => ok(undefined)),
    unsave: vi.fn<SavedMessagesApi['unsave']>(async () => ok(undefined)),
    list: vi.fn<SavedMessagesApi['list']>(async () => ok<SavedMessagePage>({ items: [], next_cursor: null, unavailable_count: 0 })),
    listIds: vi.fn<SavedMessagesApi['listIds']>(async () => ok<SavedMessageIds>({ message_ids: [], unavailable_count: 0 })),
    clearUnavailable: vi.fn<SavedMessagesApi['clearUnavailable']>(async () => ok<SavedMessagesRemoved>({ removed: 0 })),
    ...overrides,
  }
}

async function flushMicrotasks() {
  await Promise.resolve()
  await Promise.resolve()
  await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
})

describe('createSavedMessages controller', () => {
  it('fetches ids lazily only after a paint boundary (rAF + macrotask), and cold openView paints shell before list request', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    const api = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-1'], unavailable_count: 2 })),
      list: vi.fn(async () => ok({ items: [makeSavedItem('m-1')], next_cursor: null, unavailable_count: 2 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api })

    expect(api.listIds).not.toHaveBeenCalled()
    expect(ctrl.isActivated()).toBe(false)

    // loadAfterFirstPaint must NOT start /ids synchronously or in the same microtask flush
    ctrl.loadAfterFirstPaint()
    await flushMicrotasks()
    expect(api.listIds).not.toHaveBeenCalled()
    expect(ctrl.isActivated()).toBe(false)

    // Still deferred until after both rAF and the following macrotask
    await vi.advanceTimersByTimeAsync(16)
    await flushMicrotasks()
    expect(api.listIds).toHaveBeenCalledTimes(1)
    expect(ctrl.isActivated()).toBe(true)
    expect(ctrl.isSaved('m-1')).toBe(true)
    expect(ctrl.get().unavailableCount).toBe(2)

    // Cold /o/{org}/saved visit paints the loading shell before starting the list or ids request
    const coldApi = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-2'], unavailable_count: 0 })),
      list: vi.fn(async () => ok({ items: [makeSavedItem('m-2')], next_cursor: null, unavailable_count: 0 })),
    })
    const coldCtrl = createSavedMessages({ organizationId: 'org-1', api: coldApi })
    coldCtrl.openView()
    await flushMicrotasks()
    expect(coldCtrl.get().open).toBe(true)
    expect(coldCtrl.get().status).toBe('loading')
    expect(coldApi.list).not.toHaveBeenCalled()
    expect(coldApi.listIds).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(16)
    await flushMicrotasks()
    expect(coldApi.list).toHaveBeenCalledTimes(1)
    expect(coldApi.listIds).toHaveBeenCalledTimes(1)
    expect(coldCtrl.get().status).toBe('ready')
    expect(coldCtrl.get().items.map(i => i.message.id)).toEqual(['m-2'])

    // Switching org before the paint boundary cancels the deferred requests
    const cancelApi = makeFakeApi()
    const cancelCtrl = createSavedMessages({ organizationId: 'org-1', api: cancelApi })
    cancelCtrl.openView()
    cancelCtrl.switchOrganization('org-2', makeFakeApi())
    await vi.advanceTimersByTimeAsync(32)
    await flushMicrotasks()
    expect(cancelApi.list).not.toHaveBeenCalled()
    expect(cancelApi.listIds).not.toHaveBeenCalled()
  })

  it('refetches ids and open list on openView, ready, resetHistory, channel list change, and own PUT/DELETE (including unknown outcome)', async () => {
    const api = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-1'], unavailable_count: 0 })),
      list: vi.fn(async () => ok({ items: [makeSavedItem('m-1')], next_cursor: null, unavailable_count: 0 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })

    ctrl.openView()
    await flushMicrotasks()
    expect(api.listIds).toHaveBeenCalledTimes(1)
    expect(api.list).toHaveBeenCalledTimes(1)

    ctrl.ready()
    await flushMicrotasks()
    expect(api.listIds).toHaveBeenCalledTimes(2)
    expect(api.list).toHaveBeenCalledTimes(2)

    ctrl.resetHistory()
    await flushMicrotasks()
    expect(api.listIds).toHaveBeenCalledTimes(3)
    expect(api.list).toHaveBeenCalledTimes(3)

    ctrl.onChannelListChanged()
    await flushMicrotasks()
    expect(api.listIds).toHaveBeenCalledTimes(4)
    expect(api.list).toHaveBeenCalledTimes(4)

    // Own PUT success triggers refetch
    await ctrl.save('ch-1', 'm-2')
    await flushMicrotasks()
    expect(api.save).toHaveBeenCalledWith('ch-1', 'm-2', expect.any(AbortSignal))
    expect(api.listIds).toHaveBeenCalledTimes(5)
    expect(api.list).toHaveBeenCalledTimes(5)

    // Own PUT unknown outcome (network) still refetches and sets Japanese error
    api.save.mockResolvedValueOnce({ ok: false, kind: 'network' })
    const saved = await ctrl.save('ch-1', 'm-3')
    await flushMicrotasks()
    expect(saved).toBe(false)
    expect(ctrl.get().actionError?.message).toBe(SAVED_SAVE_FAILURE_MESSAGE)
    expect(api.listIds).toHaveBeenCalledTimes(6)
    expect(api.list).toHaveBeenCalledTimes(6)

    // Own DELETE unknown outcome still refetches
    api.unsave.mockResolvedValueOnce({ ok: false, kind: 'network' })
    await ctrl.unsave('ch-1', 'm-1')
    await flushMicrotasks()
    expect(api.listIds).toHaveBeenCalledTimes(7)
    expect(api.list).toHaveBeenCalledTimes(7)
  })

  it('removes items immediately on channel revoke and observed Delete', async () => {
    const api = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-1', 'm-2', 'm-3'], unavailable_count: 0 })),
      list: vi.fn(async () => ok({
        items: [
          makeSavedItem('m-1', 'ch-1'),
          makeSavedItem('m-2', 'ch-2'),
          makeSavedItem('m-3', 'ch-1'),
        ],
        next_cursor: null,
        unavailable_count: 0,
      })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })
    ctrl.openView()
    await flushMicrotasks()

    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-1', 'm-2', 'm-3'])

    // Keep revoke refetch pending so we verify immediate removal before server responds.
    const pendingIds = deferred<Result<SavedMessageIds>>()
    const pendingList = deferred<Result<SavedMessagePage>>()
    api.listIds.mockReturnValueOnce(pendingIds.promise)
    api.list.mockReturnValueOnce(pendingList.promise)

    ctrl.onChannelRevoked('ch-1')
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-2'])
    expect(ctrl.isSaved('m-1')).toBe(false)
    expect(ctrl.isSaved('m-3')).toBe(false)
    expect(ctrl.isSaved('m-2')).toBe(true)

    // Observed Delete removes m-2 immediately and invalidates the pending pre-Delete reads.
    api.listIds.mockResolvedValueOnce(ok({ message_ids: [], unavailable_count: 1 }))
    api.list.mockResolvedValueOnce(ok({ items: [], next_cursor: null, unavailable_count: 1 }))
    ctrl.onMessageDeleted('m-2')
    expect(ctrl.get().items).toEqual([])
    expect(ctrl.isSaved('m-2')).toBe(false)

    // Resolving the older pre-Delete snapshot must NOT resurrect m-2.
    pendingIds.resolve(ok({ message_ids: ['m-2'], unavailable_count: 0 }))
    pendingList.resolve(ok({ items: [makeSavedItem('m-2', 'ch-2')], next_cursor: null, unavailable_count: 0 }))
    await flushMicrotasks()
    expect(ctrl.get().items).toEqual([])
    expect(ctrl.isSaved('m-2')).toBe(false)
  })

  it('invalidates pending loadMore reads on observed Delete so a stale page cannot resurrect the deleted item', async () => {
    const page2Pending = deferred<Result<SavedMessagePage>>()
    const api = makeFakeApi({
      listIds: vi.fn()
        .mockResolvedValueOnce(ok({ message_ids: ['m-1', 'm-2'], unavailable_count: 0 }))
        .mockResolvedValueOnce(ok({ message_ids: ['m-1'], unavailable_count: 1 })),
      list: vi.fn()
        .mockResolvedValueOnce(ok({ items: [makeSavedItem('m-1')], next_cursor: 'c2', unavailable_count: 0 }))
        .mockReturnValueOnce(page2Pending.promise)
        .mockResolvedValueOnce(ok({ items: [makeSavedItem('m-1')], next_cursor: null, unavailable_count: 1 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })
    ctrl.openView()
    await flushMicrotasks()

    void ctrl.loadMore()
    expect(ctrl.get().status).toBe('loading-more')

    ctrl.onMessageDeleted('m-2')
    page2Pending.resolve(ok({ items: [makeSavedItem('m-2')], next_cursor: null, unavailable_count: 0 }))
    await flushMicrotasks()

    expect(ctrl.get().status).toBe('ready')
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-1'])
    expect(ctrl.isSaved('m-2')).toBe(false)
  })

  it('fences stale responses across Organization switch and newer requests', async () => {
    const org1Ids = deferred<Result<SavedMessageIds>>()
    const org1List = deferred<Result<SavedMessagePage>>()
    const api1 = makeFakeApi({
      listIds: vi.fn(() => org1Ids.promise),
      list: vi.fn(() => org1List.promise),
    })
    const api2 = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['org2-m1'], unavailable_count: 0 })),
      list: vi.fn(async () => ok({ items: [makeSavedItem('org2-m1', 'ch-org2')], next_cursor: null, unavailable_count: 0 })),
    })

    const ctrl = createSavedMessages({ organizationId: 'org-1', api: api1, scheduleAfterPaint: immediatePaint })
    ctrl.openView()

    // Switch Organization while org-1 requests are still in flight.
    ctrl.switchOrganization('org-2', api2)
    ctrl.openView()
    await flushMicrotasks()

    expect(ctrl.get().organizationId).toBe('org-2')
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['org2-m1'])

    // Late responses from org-1 must never overwrite org-2 state.
    org1Ids.resolve(ok({ message_ids: ['org1-stale'], unavailable_count: 9 }))
    org1List.resolve(ok({ items: [makeSavedItem('org1-stale', 'ch-org1')], next_cursor: null, unavailable_count: 9 }))
    await flushMicrotasks()

    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['org2-m1'])
    expect(ctrl.isSaved('org1-stale')).toBe(false)
    expect(ctrl.get().unavailableCount).toBe(0)

    // Out-of-order responses within the same Organization also fence stale reads.
    const slowList = deferred<Result<SavedMessagePage>>()
    const fastList = deferred<Result<SavedMessagePage>>()
    api2.list.mockReturnValueOnce(slowList.promise).mockReturnValueOnce(fastList.promise)

    ctrl.retryList()
    ctrl.retryList()
    fastList.resolve(ok({ items: [makeSavedItem('newer')], next_cursor: null, unavailable_count: 1 }))
    await flushMicrotasks()
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['newer'])

    slowList.resolve(ok({ items: [makeSavedItem('older')], next_cursor: null, unavailable_count: 5 }))
    await flushMicrotasks()
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['newer'])
    expect(ctrl.get().unavailableCount).toBe(1)
  })

  it('maps Japanese errors for saved_message_limit, message_deleted, lock_contention, 404, and 10s loading timeout', async () => {
    const api = makeFakeApi()
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, loadingTimeoutMs: 10_000, scheduleAfterPaint: immediatePaint })

    api.save.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'saved_message_limit' })
    await ctrl.save('ch-1', 'm-1')
    expect(ctrl.get().actionError?.message).toBe(SAVED_LIMIT_MESSAGE)
    expect(ctrl.get().actionError?.isLimit).toBe(true)

    api.save.mockResolvedValueOnce({ ok: false, kind: 'http', status: 409, error: 'message_deleted' })
    await ctrl.save('ch-1', 'm-2')
    expect(ctrl.get().actionError?.message).toBe(SAVED_DELETED_MESSAGE)

    api.save.mockResolvedValueOnce({ ok: false, kind: 'network', error: 'lock_contention' })
    await ctrl.save('ch-1', 'm-3')
    expect(ctrl.get().actionError?.message).toBe(SAVED_LOCK_CONTENTION_MESSAGE)

    api.save.mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'channel not found' })
    await ctrl.save('ch-1', 'm-4')
    expect(ctrl.get().actionError?.message).toBe(SAVED_NOT_FOUND_MESSAGE)

    // 10s loading timeout shows retryable error
    vi.useFakeTimers()
    const hung = deferred<Result<SavedMessagePage>>()
    api.list.mockReturnValueOnce(hung.promise)
    ctrl.openView()
    expect(ctrl.get().status).toBe('loading')
    vi.advanceTimersByTime(10_000)
    expect(ctrl.get().status).toBe('error')
    expect(ctrl.get().loadError?.message).toBe(SAVED_LIST_LOAD_FAILURE_MESSAGE)
    expect(ctrl.get().loadError?.retryable).toBe(true)
  })

  it('clears unavailable items, reports removed count, clears limit error, and handles pagination', async () => {
    const api = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-1', 'm-2'], unavailable_count: 3 })),
      list: vi.fn(async (cursor?: string) =>
        cursor === 'c2'
          ? ok({ items: [makeSavedItem('m-2')], next_cursor: null, unavailable_count: 3 })
          : ok({ items: [makeSavedItem('m-1')], next_cursor: 'c2', unavailable_count: 3 }),
      ),
      clearUnavailable: vi.fn(async () => ok({ removed: 3 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })
    ctrl.openView()
    await flushMicrotasks()

    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-1'])
    expect(ctrl.get().nextCursor).toBe('c2')
    expect(ctrl.get().unavailableCount).toBe(3)

    await ctrl.loadMore()
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-1', 'm-2'])
    expect(ctrl.get().nextCursor).toBeNull()

    api.listIds.mockResolvedValueOnce(ok({ message_ids: ['m-1', 'm-2'], unavailable_count: 0 }))
    api.list.mockResolvedValueOnce(ok({ items: [makeSavedItem('m-1'), makeSavedItem('m-2')], next_cursor: null, unavailable_count: 0 }))

    const cleared = await ctrl.clearUnavailable()
    await flushMicrotasks()
    expect(cleared).toBe(true)
    expect(api.clearUnavailable).toHaveBeenCalledTimes(1)
    expect(ctrl.get().clearUnavailableNotice).toBe(formatClearedUnavailableNotice(3))
    expect(ctrl.get().unavailableCount).toBe(0)
  })

  it('arms a fresh deadline on replacement first-page reads and loadMore, and retires timed-out generations', async () => {
    vi.useFakeTimers()
    const firstHung = deferred<Result<SavedMessagePage>>()
    const replacementHung = deferred<Result<SavedMessagePage>>()
    const api = makeFakeApi({
      list: vi.fn()
        .mockReturnValueOnce(firstHung.promise)
        .mockReturnValueOnce(replacementHung.promise),
    })
    const ctrl = createSavedMessages({
      organizationId: 'org-1',
      api,
      loadingTimeoutMs: 10_000,
      scheduleAfterPaint: immediatePaint,
    })

    ctrl.openView()
    expect(ctrl.get().status).toBe('loading')

    // At 5s, ready() replaces the pending first-page request; the replacement must get its own 10s deadline.
    vi.advanceTimersByTime(5_000)
    ctrl.ready()
    expect(ctrl.get().status).toBe('loading')

    vi.advanceTimersByTime(9_999)
    expect(ctrl.get().status).toBe('loading')
    vi.advanceTimersByTime(1)
    expect(ctrl.get().status).toBe('error')
    expect(ctrl.get().loadError?.retryable).toBe(true)

    // Timed-out generation is retired: a late response must be ignored.
    replacementHung.resolve(ok({ items: [makeSavedItem('late-page-1')], next_cursor: null, unavailable_count: 0 }))
    await flushMicrotasks()
    expect(ctrl.get().status).toBe('error')
    expect(ctrl.get().items).toEqual([])

    // Page 2 (loadMore) also gets a deadline and retires its generation on timeout.
    const page2Hung = deferred<Result<SavedMessagePage>>()
    api.list
      .mockResolvedValueOnce(ok({ items: [makeSavedItem('m-1')], next_cursor: 'c2', unavailable_count: 0 }))
      .mockReturnValueOnce(page2Hung.promise)

    ctrl.retryList()
    await flushMicrotasks()
    expect(ctrl.get().status).toBe('ready')
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-1'])

    void ctrl.loadMore()
    expect(ctrl.get().status).toBe('loading-more')
    vi.advanceTimersByTime(10_000)
    expect(ctrl.get().status).toBe('ready')
    expect(ctrl.get().loadMoreError?.message).toBe(SAVED_LOAD_MORE_FAILURE_MESSAGE)
    expect(ctrl.get().loadMoreError?.retryable).toBe(true)

    page2Hung.resolve(ok({ items: [makeSavedItem('late-page-2')], next_cursor: null, unavailable_count: 0 }))
    await flushMicrotasks()
    expect(ctrl.get().items.map(i => i.message.id)).toEqual(['m-1'])
    expect(ctrl.get().loadMoreError?.retryable).toBe(true)
  })

  it('revalidates all loaded pages without dropping page 2, and keeps shown rows on revalidation failure', async () => {
    const page1 = Array.from({ length: 50 }, (_, i) => makeSavedItem(`m-${i + 1}`))
    const page2Before = ['m-51', 'm-52', 'm-53', 'm-54', 'm-55'].map(id => makeSavedItem(id))
    const page2After = ['m-51', 'm-52', 'm-54', 'm-55'].map(id => makeSavedItem(id))

    const api = makeFakeApi({
      list: vi.fn(async (cursor?: string) =>
        cursor === 'c2'
          ? ok({ items: page2Before, next_cursor: null, unavailable_count: 0 })
          : ok({ items: page1, next_cursor: 'c2', unavailable_count: 0 }),
      ),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })
    ctrl.openView()
    await flushMicrotasks()
    await ctrl.loadMore()
    expect(ctrl.get().items).toHaveLength(55)

    // Unsave item 53 -> revalidation fetches page 1 and page 2, keeping item 54 and all loaded pages.
    api.list
      .mockResolvedValueOnce(ok({ items: page1, next_cursor: 'c2', unavailable_count: 0 }))
      .mockResolvedValueOnce(ok({ items: page2After, next_cursor: null, unavailable_count: 0 }))
    await ctrl.unsave('ch-1', 'm-53')
    await flushMicrotasks()
    expect(ctrl.get().items).toHaveLength(54)
    expect(ctrl.get().items.some(it => it.message.id === 'm-54')).toBe(true)
    expect(ctrl.get().items.some(it => it.message.id === 'm-53')).toBe(false)

    // Failed revalidation keeps the 54 loaded rows visible and surfaces a retryable loadError.
    api.list.mockResolvedValueOnce({ ok: false, kind: 'network' })
    ctrl.ready()
    await flushMicrotasks()
    expect(ctrl.get().status).toBe('ready')
    expect(ctrl.get().items).toHaveLength(54)
    expect(ctrl.get().loadError?.message).toBe(SAVED_LIST_LOAD_FAILURE_MESSAGE)
    expect(ctrl.get().loadError?.retryable).toBe(true)
  })

  it('resolves missing archived Channel and unvisited Topic context on cold visits with deduplication and org fencing', async () => {
    const channelReq = deferred<Result<Channel>>()
    const topicReq = deferred<Result<TopicSummaryResponse>>()
    const getChannel = vi.fn(() => channelReq.promise)
    const getTopicSummary = vi.fn(() => topicReq.promise)
    const api = makeFakeApi({ getChannel, getTopicSummary })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })
    ctrl.openView()
    await flushMicrotasks()

    ctrl.resolveMissingContext(['ch-archived', 'ch-archived'], [
      { channelId: 'ch-archived', topicId: 't-unvisited' },
      { channelId: 'ch-archived', topicId: 't-unvisited' },
    ])
    expect(getChannel).toHaveBeenCalledTimes(1)
    expect(getTopicSummary).toHaveBeenCalledTimes(1)

    const emptyCapabilities: Channel['capabilities'] = {
      can_add_members: { allowed: false },
      can_archive: { allowed: false },
      can_leave: { allowed: false },
      can_manage_managers: { allowed: false },
      can_remove_members: { allowed: false },
      can_rename: { allowed: false },
    }
    channelReq.resolve(ok({
      id: 'ch-archived',
      name: '古いプロジェクト',
      kind: 'channel', description: null,
      visibility: 'public',
      archived: true,
      capabilities: emptyCapabilities,
    }))
    topicReq.resolve(ok({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 1,
      observed_seq: 1,
      topic: {
        id: 't-unvisited',
        name: '議事録',
        first_seq: 1,
        last_seq: 1,
        message_count: 1,
        read_seq: 0,
        unread_count: 0,
        mention_unread_count: 0,
        latest_message: makeMessage('m-topic-1', 'ch-archived', { topic_id: 't-unvisited' }),
      },
    }))
    await flushMicrotasks()

    expect(ctrl.get().resolvedChannelNames.get('ch-archived')).toBe('古いプロジェクト')
    expect(ctrl.get().resolvedTopicNames.get('ch-archived:t-unvisited')).toBe('議事録')

    // Stale context response after switchOrganization is ignored.
    const lateChannel = deferred<Result<Channel>>()
    api.getChannel = vi.fn(() => lateChannel.promise)
    ctrl.resolveMissingContext(['ch-stale'], [])
    ctrl.switchOrganization('org-2', makeFakeApi())
    lateChannel.resolve(ok({
      id: 'ch-stale',
      name: '漏れてはいけない',
      kind: 'channel', description: null,
      visibility: 'public',
      archived: true,
      capabilities: emptyCapabilities,
    }))
    await flushMicrotasks()
    expect(ctrl.get().resolvedChannelNames.has('ch-stale')).toBe(false)
  })

  it('refetches saved messages in session on Channel rename (same IDs) and on activity_reset', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    let socket!: import('./realtime').RealtimeHandlers
    let channelName = 'general'
    const historyGen = '00000000-0000-4000-8000-000000000515'
    const makeChannel = (name: string): Channel => ({
      id: 'ch-1',
      name,
      kind: 'channel', description: null,
      visibility: 'public',
      archived: false,
      capabilities: {
        can_add_members: { allowed: false },
        can_archive: { allowed: true },
        can_leave: { allowed: false },
        can_manage_managers: { allowed: false },
        can_remove_members: { allowed: false },
        can_rename: { allowed: true },
      },
    })
    const listChannels = vi.fn(async () => ok({ history_generation: historyGen, channels: [makeChannel(channelName)] }))
    const savedApi = makeFakeApi()

    const session = createSession({
      organizationId: 'org-1',
      selfId: 'me',
      onEnded() {},
      savedMessagesApi: savedApi,
      channelsApi: { listChannels, createChannel: async () => ({ ok: false, kind: 'network' }) },
      unreadApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        markRead: async () => ({ ok: false, kind: 'network' }),
      },
      topicsApi: {
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        listTimeline: async () => ok({ authors: { identities: [] }, history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, items: [] }),
        listTopics: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, topics: [] }),
        listTopicMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
      },
      sync: {
        connect(h) { socket = h; return { send() {}, close() {} } },
        random: () => 0.5,
        api: {
          listChannelEvents: async () => ({ ok: false, kind: 'network' }),
          listMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
      },
    })

    try {
      socket.onReady()
      await vi.advanceTimersByTimeAsync(200)
      await flushMicrotasks()

      // Activate savedMessages after first paint
      session.savedMessages.loadAfterFirstPaint()
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()
      const baselineCalls = savedApi.listIds.mock.calls.length
      expect(baselineCalls).toBeGreaterThanOrEqual(1)

      // Rename Channel keeping the exact same Channel ID -> must trigger refetch
      channelName = 'renamed-general'
      socket.onEvent({ type: 'channel_list_changed' })
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      expect(savedApi.listIds.mock.calls.length).toBeGreaterThan(baselineCalls)

      // activity_reset with unchanged Channel IDs -> must also trigger refetch
      const afterRenameCalls = savedApi.listIds.mock.calls.length
      socket.onEvent({ type: 'activity_reset' })
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()
      expect(savedApi.listIds.mock.calls.length).toBeGreaterThan(afterRenameCalls)
    } finally {
      session.close()
    }
  })

  it('does not request /ids on Channel revoke before the paint boundary', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    let socket!: import('./realtime').RealtimeHandlers
    const historyGen = '00000000-0000-4000-8000-000000000515'
    const savedApi = makeFakeApi()

    const session = createSession({
      organizationId: 'org-1',
      selfId: 'me',
      onEnded() {},
      savedMessagesApi: savedApi,
      channelsApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        createChannel: async () => ({ ok: false, kind: 'network' }),
      },
      unreadApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        markRead: async () => ({ ok: false, kind: 'network' }),
      },
      topicsApi: {
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        listTimeline: async () => ok({ authors: { identities: [] }, history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, items: [] }),
        listTopics: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, topics: [] }),
        listTopicMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
      },
      sync: {
        connect(h) { socket = h; return { send() {}, close() {} } },
        random: () => 0.5,
        api: {
          listChannelEvents: async () => ({ ok: false, kind: 'network' }),
          listMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
      },
    })

    try {
      socket.onReady()
      socket.onEvent({ type: 'activity_ready' })
      // Channel revoke arrives during initial positioning before loadAfterFirstPaint / openView completes paint.
      socket.onEvent({ type: 'channel_access_revoked', channel_id: 'ch-revoked' })
      await flushMicrotasks()
      expect(session.savedMessages.isActivated()).toBe(false)
      expect(savedApi.listIds).not.toHaveBeenCalled()
      expect(savedApi.list).not.toHaveBeenCalled()

      // Even after scheduling post-paint load, a revoke before the paint callback fires must not start /ids early.
      session.savedMessages.loadAfterFirstPaint()
      socket.onEvent({ type: 'channel_access_revoked', channel_id: 'ch-revoked-2' })
      await flushMicrotasks()
      expect(savedApi.listIds).not.toHaveBeenCalled()

      // Once the paint boundary passes, /ids runs once.
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()
      expect(savedApi.listIds).toHaveBeenCalledTimes(1)
    } finally {
      session.close()
    }
  })

  it('does not poll /ids on O5 periodic ticks and refetches once per ready or activity_reset', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    let socket!: import('./realtime').RealtimeHandlers
    const historyGen = '00000000-0000-4000-8000-000000000515'
    const savedApi = makeFakeApi()

    const session = createSession({
      organizationId: 'org-1',
      selfId: 'me',
      onEnded() {},
      savedMessagesApi: savedApi,
      channelsApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        createChannel: async () => ({ ok: false, kind: 'network' }),
      },
      unreadApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        markRead: async () => ({ ok: false, kind: 'network' }),
      },
      topicsApi: {
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        listTimeline: async () => ok({ authors: { identities: [] }, history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, items: [] }),
        listTopics: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, topics: [] }),
        listTopicMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
      },
      sync: {
        connect(h) { socket = h; return { send() {}, close() {} } },
        random: () => 0.5,
        api: {
          listChannelEvents: async () => ({ ok: false, kind: 'network' }),
          listMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
      },
    })

    try {
      socket.onReady()
      // Before activation, activity_ready, activity_reset, and O5 ticks must not request /ids.
      socket.onEvent({ type: 'activity_ready' })
      socket.onEvent({ type: 'activity_reset' })
      await vi.advanceTimersByTimeAsync(65_000)
      await flushMicrotasks()
      expect(savedApi.listIds).not.toHaveBeenCalled()

      // After first display (view never opened), /ids loads once, then O5 ticks must NOT poll /ids.
      session.savedMessages.loadAfterFirstPaint()
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()
      expect(savedApi.listIds).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(90_000)
      await flushMicrotasks()
      expect(savedApi.listIds).toHaveBeenCalledTimes(1)

      // activity_ready triggers exactly one refetch (not both ready + reset).
      socket.onEvent({ type: 'activity_ready' })
      await flushMicrotasks()
      expect(savedApi.listIds).toHaveBeenCalledTimes(2)

      // activity_reset triggers exactly one refetch.
      socket.onEvent({ type: 'activity_reset' })
      await flushMicrotasks()
      expect(savedApi.listIds).toHaveBeenCalledTimes(3)
    } finally {
      session.close()
    }
  })

  it('invalidates resolved Channel and Topic names on reset so renamed archived Channels refetch fresh names', async () => {
    const emptyCapabilities: Channel['capabilities'] = {
      can_add_members: { allowed: false },
      can_archive: { allowed: false },
      can_leave: { allowed: false },
      can_manage_managers: { allowed: false },
      can_remove_members: { allowed: false },
      can_rename: { allowed: false },
    }
    let currentChannelName = 'archived-old'
    let currentTopicName = 'topic-old'
    const getChannel = vi.fn(async (id: string) => ok<Channel>({
      id,
      name: currentChannelName,
      kind: 'channel', description: null,
      visibility: 'public',
      archived: true,
      capabilities: emptyCapabilities,
    }))
    const getTopicSummary = vi.fn(async (channelId: string, topicId: string) => ok<TopicSummaryResponse>({
      history_generation: '00000000-0000-4000-8000-000000000515',
      as_of_seq: 1,
      observed_seq: 1,
      topic: {
        id: topicId,
        name: currentTopicName,
        first_seq: 1,
        last_seq: 1,
        message_count: 1,
        read_seq: 0,
        unread_count: 0,
        mention_unread_count: 0,
        latest_message: makeMessage('m-topic-1', channelId, { topic_id: topicId }),
      },
    }))
    const api = makeFakeApi({
      getChannel,
      getTopicSummary,
      list: vi.fn(async () => ok({ items: [makeSavedItem('m-1', 'ch-archived')], next_cursor: null, unavailable_count: 0 })),
      listIds: vi.fn(async () => ok({ message_ids: ['m-1'], unavailable_count: 0 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, scheduleAfterPaint: immediatePaint })
    ctrl.openView()
    await flushMicrotasks()

    ctrl.resolveMissingContext(['ch-archived'], [{ channelId: 'ch-archived', topicId: 't-1' }])
    await flushMicrotasks()
    expect(ctrl.get().resolvedChannelNames.get('ch-archived')).toBe('archived-old')
    expect(ctrl.get().resolvedTopicNames.get('ch-archived:t-1')).toBe('topic-old')
    expect(getChannel).toHaveBeenCalledTimes(1)
    expect(getTopicSummary).toHaveBeenCalledTimes(1)

    // Channel is restored, renamed, and rearchived while disconnected; client resets.
    currentChannelName = 'archived-renamed'
    currentTopicName = 'topic-renamed'
    ctrl.resetHistory()
    expect(ctrl.get().resolvedChannelNames.has('ch-archived')).toBe(false)
    expect(ctrl.get().resolvedTopicNames.has('ch-archived:t-1')).toBe(false)

    ctrl.resolveMissingContext(['ch-archived'], [{ channelId: 'ch-archived', topicId: 't-1' }])
    await flushMicrotasks()
    expect(getChannel).toHaveBeenCalledTimes(2)
    expect(getTopicSummary).toHaveBeenCalledTimes(2)
    expect(ctrl.get().resolvedChannelNames.get('ch-archived')).toBe('archived-renamed')
    expect(ctrl.get().resolvedTopicNames.get('ch-archived:t-1')).toBe('topic-renamed')
  })

  it('makes 0 extra context lookups on an unrelated Channel list change with 50 saved items in distinct archived Channels', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    let socket!: import('./realtime').RealtimeHandlers
    const historyGen = '00000000-0000-4000-8000-000000000515'
    const emptyCapabilities: Channel['capabilities'] = {
      can_add_members: { allowed: false },
      can_archive: { allowed: false },
      can_leave: { allowed: false },
      can_manage_managers: { allowed: false },
      can_remove_members: { allowed: false },
      can_rename: { allowed: false },
    }
    const archivedChannelIds = Array.from({ length: 50 }, (_, i) => `ch-arch-${i + 1}`)
    const archivedTopics = archivedChannelIds.map((channelId, i) => ({ channelId, topicId: `t-${i + 1}` }))
    const savedItems = archivedChannelIds.map((channelId, i) => ({
      ...makeSavedItem(`m-${i + 1}`, channelId),
      message: makeMessage(`m-${i + 1}`, channelId, { topic_id: `t-${i + 1}` }),
    }))
    let activeChannels: Channel[] = [
      { id: 'ch-active', name: 'general', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
    ]
    const getChannel = vi.fn(async (id: string) => ok<Channel>({
      id,
      name: `archived-${id}`,
      kind: 'channel', description: null,
      visibility: 'public',
      archived: true,
      capabilities: emptyCapabilities,
    }))
    const getTopicSummary = vi.fn(async (channelId: string, topicId: string) => ok<TopicSummaryResponse>({
      history_generation: historyGen,
      as_of_seq: 1,
      observed_seq: 1,
      topic: {
        id: topicId,
        name: `topic-${topicId}`,
        first_seq: 1,
        last_seq: 1,
        message_count: 1,
        read_seq: 0,
        unread_count: 0,
        mention_unread_count: 0,
        latest_message: makeMessage(`m-${topicId}`, channelId, { topic_id: topicId }),
      },
    }))
    const savedApi = makeFakeApi({
      getChannel,
      listIds: vi.fn(async () => ok({ message_ids: savedItems.map(it => it.message.id), unavailable_count: 0 })),
      list: vi.fn(async () => ok({ items: savedItems, next_cursor: null, unavailable_count: 0 })),
    })

    const session = createSession({
      organizationId: 'org-1',
      selfId: 'me',
      onEnded() {},
      savedMessagesApi: savedApi,
      channelsApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: activeChannels }),
        createChannel: async () => ({ ok: false, kind: 'network' }),
        getChannel: async id => ok(activeChannels.find(c => c.id === id)!),
      },
      unreadApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        markRead: async () => ({ ok: false, kind: 'network' }),
      },
      topicsApi: {
        getTopicSummary,
        listTimeline: async () => ok({ authors: { identities: [] }, history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, items: [] }),
        listTopics: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, topics: [] }),
        listTopicMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
      },
      sync: {
        connect(h) { socket = h; return { send() {}, close() {} } },
        random: () => 0.5,
        api: {
          listChannelEvents: async () => ({ ok: false, kind: 'network' }),
          listMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
      },
    })

    try {
      socket.onReady()
      await vi.advanceTimersByTimeAsync(200)
      await flushMicrotasks()

      session.savedMessages.openView()
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()

      session.savedMessages.resolveMissingContext(archivedChannelIds, archivedTopics)
      await flushMicrotasks()
      expect(getChannel).toHaveBeenCalledTimes(50)
      expect(getTopicSummary).toHaveBeenCalledTimes(50)
      expect(session.savedMessages.get().resolvedChannelNames.size).toBe(50)
      expect(session.savedMessages.get().resolvedTopicNames.size).toBe(50)

      // Unrelated active Channel list change (rename active channel + add new active channel)
      activeChannels = [
        { id: 'ch-active', name: 'general-renamed', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
        { id: 'ch-new', name: 'announcements', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
      ]
      socket.onEvent({ type: 'channel_list_changed' })
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()

      session.savedMessages.resolveMissingContext(archivedChannelIds, archivedTopics)
      await flushMicrotasks()
      expect(getChannel).toHaveBeenCalledTimes(50)
      expect(getTopicSummary).toHaveBeenCalledTimes(50)
      expect(session.savedMessages.get().resolvedChannelNames.size).toBe(50)
      expect(session.savedMessages.get().resolvedTopicNames.size).toBe(50)
    } finally {
      session.close()
    }
  })

  it('re-looks up a renamed or newly archived Channel exactly once without re-querying unrelated archived Channels', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'requestAnimationFrame', 'cancelAnimationFrame'] })
    let socket!: import('./realtime').RealtimeHandlers
    const historyGen = '00000000-0000-4000-8000-000000000515'
    const emptyCapabilities: Channel['capabilities'] = {
      can_add_members: { allowed: false },
      can_archive: { allowed: false },
      can_leave: { allowed: false },
      can_manage_managers: { allowed: false },
      can_remove_members: { allowed: false },
      can_rename: { allowed: false },
    }
    const channelNames = new Map<string, { name: string; archived: boolean }>([
      ['ch-rename', { name: 'rename-old', archived: false }],
      ['ch-archive', { name: 'archive-old', archived: false }],
      ['ch-other', { name: 'other-archived', archived: true }],
    ])
    let activeChannels: Channel[] = [
      { id: 'ch-rename', name: 'rename-old', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
      { id: 'ch-archive', name: 'archive-old', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
    ]
    const getChannel = vi.fn(async (id: string) => {
      const entry = channelNames.get(id) ?? { name: id, archived: true }
      return ok<Channel>({
        id,
        name: entry.name,
        kind: 'channel', description: null,
        visibility: 'public',
        archived: entry.archived,
        capabilities: emptyCapabilities,
      })
    })
    const getTopicSummary = vi.fn(async (channelId: string, topicId: string) => ok<TopicSummaryResponse>({
      history_generation: historyGen,
      as_of_seq: 1,
      observed_seq: 1,
      topic: {
        id: topicId,
        name: `topic-${channelId}`,
        first_seq: 1,
        last_seq: 1,
        message_count: 1,
        read_seq: 0,
        unread_count: 0,
        mention_unread_count: 0,
        latest_message: makeMessage(`m-${channelId}`, channelId, { topic_id: topicId }),
      },
    }))
    const allIds = ['ch-rename', 'ch-archive', 'ch-other']
    const allTopics = allIds.map(channelId => ({ channelId, topicId: `t-${channelId}` }))
    const savedApi = makeFakeApi({
      getChannel,
      listIds: vi.fn(async () => ok({ message_ids: ['m-1', 'm-2', 'm-3'], unavailable_count: 0 })),
      list: vi.fn(async () => ok({
        items: allIds.map((channelId, i) => ({
          ...makeSavedItem(`m-${i + 1}`, channelId),
          message: makeMessage(`m-${i + 1}`, channelId, { topic_id: `t-${channelId}` }),
        })),
        next_cursor: null,
        unavailable_count: 0,
      })),
    })

    const session = createSession({
      organizationId: 'org-1',
      selfId: 'me',
      onEnded() {},
      savedMessagesApi: savedApi,
      channelsApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: activeChannels }),
        createChannel: async () => ({ ok: false, kind: 'network' }),
        getChannel: async id => ok(activeChannels.find(c => c.id === id)!),
      },
      unreadApi: {
        listChannels: async () => ok({ history_generation: historyGen, channels: [] }),
        getTopicSummary: async () => ({ ok: false, kind: 'network' }),
        markRead: async () => ({ ok: false, kind: 'network' }),
      },
      topicsApi: {
        getTopicSummary,
        listTimeline: async () => ok({ authors: { identities: [] }, history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, items: [] }),
        listTopics: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, has_more: false, topics: [] }),
        listTopicMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
      },
      sync: {
        connect(h) { socket = h; return { send() {}, close() {} } },
        random: () => 0.5,
        api: {
          listChannelEvents: async () => ({ ok: false, kind: 'network' }),
          listMessages: async () => ok({ history_generation: historyGen, as_of_seq: 0, observed_seq: 0, messages: [], has_more: false }),
          sendMessage: async () => ({ ok: false, kind: 'network' }),
        },
      },
    })

    try {
      socket.onReady()
      await vi.advanceTimersByTimeAsync(200)
      await flushMicrotasks()

      session.savedMessages.openView()
      await vi.advanceTimersByTimeAsync(20)
      await flushMicrotasks()

      session.savedMessages.resolveMissingContext(allIds, allTopics)
      await flushMicrotasks()
      expect(getChannel).toHaveBeenCalledTimes(3)
      expect(getTopicSummary).toHaveBeenCalledTimes(3)

      // 1) Rename ch-rename: only ch-rename (and its topic) is dropped and looked up again once.
      channelNames.set('ch-rename', { name: 'rename-new', archived: false })
      activeChannels = [
        { id: 'ch-rename', name: 'rename-new', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
        { id: 'ch-archive', name: 'archive-old', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
      ]
      socket.onEvent({ type: 'channel_list_changed' })
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()

      session.savedMessages.resolveMissingContext(allIds, allTopics)
      await flushMicrotasks()
      expect(getChannel).toHaveBeenCalledTimes(4)
      expect(getChannel.mock.calls[3]?.[0]).toBe('ch-rename')
      expect(getTopicSummary).toHaveBeenCalledTimes(4)
      expect(getTopicSummary.mock.calls[3]?.[0]).toBe('ch-rename')
      expect(session.savedMessages.get().resolvedChannelNames.get('ch-rename')).toBe('rename-new')
      expect(session.savedMessages.get().resolvedChannelNames.get('ch-other')).toBe('other-archived')

      // 2) Newly archive ch-archive (disappears from active list): only ch-archive (and its topic) is looked up again once.
      channelNames.set('ch-archive', { name: 'archive-final', archived: true })
      activeChannels = [
        { id: 'ch-rename', name: 'rename-new', kind: 'channel', description: null, visibility: 'public', archived: false, capabilities: emptyCapabilities },
      ]
      socket.onEvent({ type: 'channel_list_changed' })
      await vi.advanceTimersByTimeAsync(250)
      await flushMicrotasks()

      session.savedMessages.resolveMissingContext(allIds, allTopics)
      await flushMicrotasks()
      expect(getChannel).toHaveBeenCalledTimes(5)
      expect(getChannel.mock.calls[4]?.[0]).toBe('ch-archive')
      expect(getTopicSummary).toHaveBeenCalledTimes(5)
      expect(getTopicSummary.mock.calls[4]?.[0]).toBe('ch-archive')
      expect(session.savedMessages.get().resolvedChannelNames.get('ch-archive')).toBe('archive-final')
      expect(session.savedMessages.get().resolvedChannelNames.get('ch-other')).toBe('other-archived')
    } finally {
      session.close()
    }
  })
})

describe('Saved Messages keymap, URL, and palette', () => {
  it('matches S on a focused Message row and obeys IME, text-field, modifier, and row-target rules', () => {
    const row = { tagName: 'ARTICLE' }
    const childButton = { tagName: 'BUTTON' }
    const textarea = { tagName: 'TEXTAREA', value: '' }
    const input = { tagName: 'INPUT', getAttribute: () => 'text', value: '' }
    const editable = { tagName: 'DIV', isContentEditable: true }

    expect(shouldToggleSaveFromRowKey({ key: 's', target: row, currentTarget: row })).toBe(true)
    expect(shouldToggleSaveFromRowKey({ key: 'S', target: row, currentTarget: row })).toBe(true)
    expect(matchMessageRowShortcut({ key: 's', target: row, currentTarget: row })).toBe('message-toggle-save')

    // IME composition blocked
    expect(shouldToggleSaveFromRowKey({ key: 's', isComposing: true, target: row, currentTarget: row })).toBe(false)
    expect(shouldToggleSaveFromRowKey({ key: 's', keyCode: IME_COMPOSING_KEY_CODE, target: row, currentTarget: row })).toBe(false)

    // Text fields blocked
    expect(shouldToggleSaveFromRowKey({ key: 's', target: textarea, currentTarget: textarea })).toBe(false)
    expect(shouldToggleSaveFromRowKey({ key: 's', target: input, currentTarget: input })).toBe(false)
    expect(shouldToggleSaveFromRowKey({ key: 's', target: editable, currentTarget: editable })).toBe(false)

    // Child control inside row blocked (target !== currentTarget)
    expect(shouldToggleSaveFromRowKey({ key: 's', target: childButton, currentTarget: row })).toBe(false)

    // Modifiers blocked (preserves browser Cmd+S / Ctrl+S)
    expect(shouldToggleSaveFromRowKey({ key: 's', metaKey: true, target: row, currentTarget: row })).toBe(false)
    expect(shouldToggleSaveFromRowKey({ key: 's', ctrlKey: true, target: row, currentTarget: row })).toBe(false)
    expect(shouldToggleSaveFromRowKey({ key: 's', altKey: true, target: row, currentTarget: row })).toBe(false)
    expect(shouldToggleSaveFromRowKey({ key: 's', shiftKey: true, target: row, currentTarget: row })).toBe(false)

    // Listed in ⌘/ shortcut groups
    const groups = getShortcutGroups('mac')
    const msgGroup = groups.find(g => g.category === 'messages')
    expect(msgGroup?.items.some(item => item.id === 'message-toggle-save' && item.keys === 'S')).toBe(true)
  })

  it('parses, serializes, and navigates /o/{org}/saved', () => {
    const parsed = parseNavigation('/o/org-1/saved')
    expect(parsed).toEqual({
      organizationId: 'org-1',
      channelId: null,
      topicId: null,
      panel: null,
      saved: true,
    })
    expect(serializeNavigation(parsed!)).toBe('/o/org-1/saved')

    let href = 'https://example.test/o/org-1/c/ch-1'
    const nav = createNavigation({
      location: { get href() { return href } },
      history: {
        state: null,
        pushState(_s: unknown, _t: string, url: string) { href = `https://example.test${url}` },
        replaceState(_s: unknown, _t: string, url: string) { href = `https://example.test${url}` },
      },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as NavigationBrowser)

    expect(nav.navigate({ type: 'saved', organizationId: 'org-1' })).toBe(true)
    expect(href).toBe('https://example.test/o/org-1/saved')
    expect(nav.get().target?.saved).toBe(true)
    expect(nav.get().focus).toBe('heading')
    nav.destroy()
  })

  it('includes 保存済みを開く in palette 操作 group only when available', () => {
    const available = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        openSaved: true,
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
    })
    expect(available.some(item => item.group === 'action' && item.label === '保存済みを開く' && item.command.kind === 'open-saved')).toBe(true)

    const unavailable = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        openSaved: false,
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
      },
    })
    expect(unavailable.some(item => item.command.kind === 'open-saved')).toBe(false)
  })
})
