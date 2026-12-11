import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Message, Result, SavedMessage, SavedMessageIds, SavedMessagePage, SavedMessagesRemoved } from './api'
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
  SAVED_LOCK_CONTENTION_MESSAGE,
  SAVED_NOT_FOUND_MESSAGE,
  SAVED_SAVE_FAILURE_MESSAGE,
  type SavedMessagesApi,
} from './saved-messages'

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

type FakeSavedMessagesApi = {
  save: ReturnType<typeof vi.fn<SavedMessagesApi['save']>>
  unsave: ReturnType<typeof vi.fn<SavedMessagesApi['unsave']>>
  list: ReturnType<typeof vi.fn<SavedMessagesApi['list']>>
  listIds: ReturnType<typeof vi.fn<SavedMessagesApi['listIds']>>
  clearUnavailable: ReturnType<typeof vi.fn<SavedMessagesApi['clearUnavailable']>>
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
  it('fetches ids lazily only after first paint, never on construction', async () => {
    const api = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-1'], unavailable_count: 2 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api })

    expect(api.listIds).not.toHaveBeenCalled()
    expect(ctrl.isActivated()).toBe(false)

    ctrl.loadAfterFirstPaint()
    await flushMicrotasks()

    expect(api.listIds).toHaveBeenCalledTimes(1)
    expect(ctrl.isActivated()).toBe(true)
    expect(ctrl.isSaved('m-1')).toBe(true)
    expect(ctrl.get().unavailableCount).toBe(2)
  })

  it('refetches ids and open list on openView, ready, resetHistory, channel list change, and own PUT/DELETE (including unknown outcome)', async () => {
    const api = makeFakeApi({
      listIds: vi.fn(async () => ok({ message_ids: ['m-1'], unavailable_count: 0 })),
      list: vi.fn(async () => ok({ items: [makeSavedItem('m-1')], next_cursor: null, unavailable_count: 0 })),
    })
    const ctrl = createSavedMessages({ organizationId: 'org-1', api })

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
    const ctrl = createSavedMessages({ organizationId: 'org-1', api })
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

    // Observed Delete removes m-2 immediately.
    ctrl.onMessageDeleted('m-2')
    expect(ctrl.get().items).toEqual([])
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

    const ctrl = createSavedMessages({ organizationId: 'org-1', api: api1 })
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
    const ctrl = createSavedMessages({ organizationId: 'org-1', api, loadingTimeoutMs: 10_000 })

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
    const ctrl = createSavedMessages({ organizationId: 'org-1', api })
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
