/**
 * Per-Organization Saved Messages controller (Layer 3, plain `.ts`, no `$state`).
 * Owns HTTP requests, lazy post-first-paint ids loading, refetch triggers,
 * immediate revoke/Delete removal, and stale-response fencing across requests and Organization switches.
 */
import * as api from './api'

export const SAVED_MESSAGES_LOADING_TIMEOUT_MS = 10_000

export const SAVED_EMPTY_MESSAGE =
  '保存したメッセージはありません。メッセージの「保存」から追加できます。'
export const SAVED_LIMIT_MESSAGE =
  '保存できるメッセージは1,000件までです。不要な保存を解除してから、もう一度お試しください。'
export const SAVED_DELETED_MESSAGE =
  'このメッセージは削除されているため、保存できません。'
export const SAVED_LOCK_CONTENTION_MESSAGE =
  '処理が混み合っています。しばらくしてから、もう一度お試しください。'
export const SAVED_NOT_FOUND_MESSAGE =
  'このメッセージは表示できないため、保存できません。'
export const SAVED_SAVE_FAILURE_MESSAGE =
  '保存できませんでした。通信状況を確認して、もう一度お試しください。'
export const SAVED_UNSAVE_FAILURE_MESSAGE =
  '保存を解除できませんでした。通信状況を確認して、もう一度お試しください。'
export const SAVED_LIST_LOAD_FAILURE_MESSAGE =
  '保存済みメッセージを読み込めませんでした。通信状況を確認して、もう一度お試しください。'
export const SAVED_LOAD_MORE_FAILURE_MESSAGE =
  '追加の保存済みメッセージを読み込めませんでした。通信状況を確認して、もう一度お試しください。'
export const SAVED_INVALID_CURSOR_MESSAGE =
  '保存済みメッセージの続きを読み込めませんでした。最初から読み込み直してください。'
export const SAVED_CLEAR_UNAVAILABLE_FAILURE_MESSAGE =
  '表示できない保存を解除できませんでした。通信状況を確認して、もう一度お試しください。'

export function formatUnavailableCountNotice(count: number): string {
  return `表示できない保存済みメッセージが ${count} 件あります（削除されたか、閲覧できなくなったメッセージです）。`
}

export function formatClearedUnavailableNotice(removed: number): string {
  return `${removed} 件の保存を解除しました。`
}

export type AfterPaintScheduler = (callback: () => void) => () => void

function defaultScheduleAfterPaint(callback: () => void): () => void {
  let cancelled = false
  let rafId: number | null = null
  let timerId: ReturnType<typeof setTimeout> | null = null
  const runMacrotask = () => {
    timerId = setTimeout(() => {
      timerId = null
      if (!cancelled) callback()
    }, 0)
  }
  if (typeof requestAnimationFrame === 'function') {
    rafId = requestAnimationFrame(() => {
      rafId = null
      if (!cancelled) runMacrotask()
    })
  } else {
    runMacrotask()
  }
  return () => {
    cancelled = true
    if (rafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(rafId)
      rafId = null
    }
    if (timerId !== null) {
      clearTimeout(timerId)
      timerId = null
    }
  }
}

export type SavedMessagesApi = {
  save(channelId: string, messageId: string, signal?: AbortSignal): Promise<api.Result<undefined>>
  unsave(channelId: string, messageId: string, signal?: AbortSignal): Promise<api.Result<undefined>>
  list(cursor?: string, signal?: AbortSignal): Promise<api.Result<api.SavedMessagePage>>
  listIds(signal?: AbortSignal): Promise<api.Result<api.SavedMessageIds>>
  clearUnavailable(signal?: AbortSignal): Promise<api.Result<api.SavedMessagesRemoved>>
  getChannel?: (channelId: string, signal?: AbortSignal) => Promise<api.Result<api.Channel>>
  getTopicSummary?: (channelId: string, topicId: string, signal?: AbortSignal) => Promise<api.Result<api.TopicSummaryResponse>>
}

export function savedMessagesApi(organizationId: string): SavedMessagesApi {
  return {
    save: (channelId, messageId, signal) => api.saveMessage(organizationId, channelId, messageId, undefined, signal),
    unsave: (channelId, messageId, signal) => api.unsaveMessage(organizationId, channelId, messageId, undefined, signal),
    list: (cursor, signal) => api.listSavedMessages(organizationId, cursor, undefined, signal),
    listIds: (signal) => api.listSavedMessageIds(organizationId, undefined, signal),
    clearUnavailable: (signal) => api.clearUnavailableSavedMessages(organizationId, undefined, signal),
    getChannel: (channelId, signal) => api.getChannel(organizationId, channelId, undefined, signal),
    getTopicSummary: (channelId, topicId, signal) => api.getTopicSummary(organizationId, channelId, topicId, undefined, signal),
  }
}

export type SavedMessagesActionError = {
  readonly channelId: string
  readonly messageId: string
  readonly message: string
  readonly isLimit?: boolean
}

export type SavedMessagesLoadError = {
  readonly message: string
  readonly retryable: boolean
  readonly invalidCursor?: boolean
}

export type SavedMessagesState = {
  readonly organizationId: string
  readonly open: boolean
  readonly idsLoaded: boolean
  readonly savedIds: ReadonlySet<string>
  readonly unavailableCount: number
  readonly status: 'idle' | 'loading' | 'ready' | 'loading-more' | 'error'
  readonly items: readonly api.SavedMessage[]
  readonly nextCursor: string | null
  readonly loadError: SavedMessagesLoadError | null
  readonly loadMoreError: SavedMessagesLoadError | null
  readonly pendingIds: ReadonlySet<string>
  readonly actionError: SavedMessagesActionError | null
  readonly clearingUnavailable: boolean
  readonly clearUnavailableNotice: string | null
  readonly clearUnavailableError: string | null
  readonly resolvedChannelNames: ReadonlyMap<string, string>
  readonly resolvedTopicNames: ReadonlyMap<string, string>
}

export type SavedMessagesOptions = {
  organizationId: string
  api?: SavedMessagesApi
  onAccess?: (result: api.Result<unknown>) => void
  loadingTimeoutMs?: number
  scheduleAfterPaint?: AfterPaintScheduler
}

function isAccessDenial(result: Extract<api.Result<unknown>, { ok: false }>): boolean {
  return api.isSessionEnded(result) || api.isOrganizationUnavailable(result)
}

function mapSaveError(result: Extract<api.Result<unknown>, { ok: false }>): { message: string; isLimit?: boolean } {
  if (result.kind === 'http') {
    if (result.status === 409 && result.error === 'saved_message_limit') {
      return { message: SAVED_LIMIT_MESSAGE, isLimit: true }
    }
    if (result.status === 409 && result.error === 'message_deleted') {
      return { message: SAVED_DELETED_MESSAGE }
    }
    if (result.status === 404) {
      return { message: SAVED_NOT_FOUND_MESSAGE }
    }
  }
  if (result.error === 'lock_contention') {
    return { message: SAVED_LOCK_CONTENTION_MESSAGE }
  }
  return { message: SAVED_SAVE_FAILURE_MESSAGE }
}

function mapUnsaveError(result: Extract<api.Result<unknown>, { ok: false }>): string {
  if (result.error === 'lock_contention') return SAVED_LOCK_CONTENTION_MESSAGE
  return SAVED_UNSAVE_FAILURE_MESSAGE
}

function mapClearUnavailableError(result: Extract<api.Result<unknown>, { ok: false }>): string {
  if (result.error === 'lock_contention') return SAVED_LOCK_CONTENTION_MESSAGE
  return SAVED_CLEAR_UNAVAILABLE_FAILURE_MESSAGE
}

function isRetryableFailure(result: Extract<api.Result<unknown>, { ok: false }>): boolean {
  return result.kind === 'network' || (result.kind === 'http' && (result.status === 429 || result.status >= 500))
}

function emptyState(organizationId: string): SavedMessagesState {
  return {
    organizationId,
    open: false,
    idsLoaded: false,
    savedIds: new Set<string>(),
    unavailableCount: 0,
    status: 'idle',
    items: [],
    nextCursor: null,
    loadError: null,
    loadMoreError: null,
    pendingIds: new Set<string>(),
    actionError: null,
    clearingUnavailable: false,
    clearUnavailableNotice: null,
    clearUnavailableError: null,
    resolvedChannelNames: new Map<string, string>(),
    resolvedTopicNames: new Map<string, string>(),
  }
}

export function createSavedMessages(options: SavedMessagesOptions) {
  let currentOrgId = options.organizationId
  let source = options.api ?? savedMessagesApi(options.organizationId)
  const loadingTimeoutMs = options.loadingTimeoutMs ?? SAVED_MESSAGES_LOADING_TIMEOUT_MS
  const scheduleAfterPaint = options.scheduleAfterPaint ?? defaultScheduleAfterPaint
  const listeners = new Set<() => void>()

  let state: SavedMessagesState = emptyState(currentOrgId)
  let closed = false
  let unavailable = false
  let activated = false
  let loadedPageCount = 1
  let scopeGen = 0
  let idsGen = 0
  let listGen = 0
  let loadMoreGen = 0
  let clearGen = 0
  let contextGen = 0
  let idsInFlight = false
  let idsAbort: AbortController | null = null
  let listAbort: AbortController | null = null
  let loadMoreAbort: AbortController | null = null
  let clearAbort: AbortController | null = null
  const mutationAborts = new Set<AbortController>()
  const contextAborts = new Map<AbortController, string>()
  const attemptedChannels = new Set<string>()
  const attemptedTopics = new Set<string>()
  let loadingTimer: ReturnType<typeof setTimeout> | null = null
  let loadMoreTimer: ReturnType<typeof setTimeout> | null = null
  let cancelPendingPaint: (() => void) | null = null
  let pendingIdsFetch = false
  let pendingOpenFetch = false

  function emit() {
    for (const listener of [...listeners]) listener()
  }

  function update(patch: Partial<SavedMessagesState>) {
    state = { ...state, ...patch }
    emit()
  }

  function clearLoadingTimer() {
    if (loadingTimer !== null) {
      clearTimeout(loadingTimer)
      loadingTimer = null
    }
  }

  function clearLoadMoreTimer() {
    if (loadMoreTimer !== null) {
      clearTimeout(loadMoreTimer)
      loadMoreTimer = null
    }
  }

  function clearPendingPaint() {
    pendingIdsFetch = false
    pendingOpenFetch = false
    if (cancelPendingPaint !== null) {
      const cancel = cancelPendingPaint
      cancelPendingPaint = null
      cancel()
    }
  }

  function abortAll() {
    clearPendingPaint()
    clearLoadingTimer()
    clearLoadMoreTimer()
    idsAbort?.abort(); idsAbort = null; idsInFlight = false
    listAbort?.abort(); listAbort = null
    loadMoreAbort?.abort(); loadMoreAbort = null
    clearAbort?.abort(); clearAbort = null
    for (const ctrl of mutationAborts) ctrl.abort()
    mutationAborts.clear()
    for (const ctrl of contextAborts.keys()) ctrl.abort()
    contextAborts.clear()
    attemptedChannels.clear()
    attemptedTopics.clear()
  }

  function isActiveScope(gen: number): boolean {
    return !closed && !unavailable && gen === scopeGen
  }

  function schedulePaintTask(needList: boolean) {
    pendingIdsFetch = true
    if (needList) pendingOpenFetch = true
    if (cancelPendingPaint !== null) return
    const gen = scopeGen
    cancelPendingPaint = scheduleAfterPaint(() => {
      cancelPendingPaint = null
      const runList = pendingOpenFetch
      const runIds = pendingIdsFetch
      pendingOpenFetch = false
      pendingIdsFetch = false
      if (!isActiveScope(gen)) return
      activated = true
      if (runList && state.open) {
        void refreshIds()
        void refreshList(true)
      } else if (runIds && !state.idsLoaded && !idsInFlight) {
        void refreshIds()
      }
    })
  }

  function armListDeadline(gen: number, reqGen: number, abort: AbortController) {
    clearLoadingTimer()
    if (loadingTimeoutMs <= 0) return
    loadingTimer = setTimeout(() => {
      loadingTimer = null
      if (!isActiveScope(gen) || reqGen !== listGen || !state.open) return
      ++listGen
      ++loadMoreGen
      abort.abort()
      if (listAbort === abort) listAbort = null
      const keepRows = state.items.length > 0
      update({
        status: keepRows ? 'ready' : 'error',
        loadError: { message: SAVED_LIST_LOAD_FAILURE_MESSAGE, retryable: true },
      })
    }, loadingTimeoutMs)
  }

  function armLoadMoreDeadline(gen: number, reqListGen: number, reqMoreGen: number, abort: AbortController) {
    clearLoadMoreTimer()
    if (loadingTimeoutMs <= 0) return
    loadMoreTimer = setTimeout(() => {
      loadMoreTimer = null
      if (!isActiveScope(gen) || reqListGen !== listGen || reqMoreGen !== loadMoreGen || !state.open) return
      ++loadMoreGen
      abort.abort()
      if (loadMoreAbort === abort) loadMoreAbort = null
      update({
        status: 'ready',
        loadMoreError: { message: SAVED_LOAD_MORE_FAILURE_MESSAGE, retryable: true },
      })
    }, loadingTimeoutMs)
  }

  async function refreshIds(): Promise<void> {
    if (closed || unavailable) return
    const gen = scopeGen
    const reqGen = ++idsGen
    idsAbort?.abort()
    const abort = new AbortController()
    idsAbort = abort
    idsInFlight = true
    const result = await source.listIds(abort.signal)
    if (idsAbort === abort) {
      idsAbort = null
      idsInFlight = false
    }
    if (!isActiveScope(gen) || reqGen !== idsGen) return
    options.onAccess?.(result)
    if (!isActiveScope(gen) || reqGen !== idsGen) return
    if (!result.ok) return
    update({
      idsLoaded: true,
      savedIds: new Set(result.data.message_ids),
      unavailableCount: result.data.unavailable_count,
    })
  }

  async function refreshList(showSkeleton: boolean): Promise<void> {
    if (closed || unavailable || !state.open) return
    const gen = scopeGen
    const reqGen = ++listGen
    ++loadMoreGen
    listAbort?.abort()
    loadMoreAbort?.abort(); loadMoreAbort = null
    clearLoadingTimer()
    clearLoadMoreTimer()
    const abort = new AbortController()
    listAbort = abort

    const hasRows = state.items.length > 0
    const showInitialSkeleton = !hasRows && (showSkeleton || state.status === 'idle' || state.status === 'error' || state.status === 'loading')
    const targetPages = !showSkeleton && hasRows && loadedPageCount > 1 ? loadedPageCount : 1

    if (showInitialSkeleton) {
      update({
        status: 'loading',
        loadError: null,
        loadMoreError: null,
      })
    } else if (state.loadMoreError || state.loadError) {
      update({ loadError: null, loadMoreError: null })
    }

    const collected: api.SavedMessage[] = []
    const seen = new Set<string>()
    let cursor: string | undefined = undefined
    let lastCursor: string | null = null
    let lastUnavailableCount = state.unavailableCount
    let fetchedPages = 0

    for (let page = 0; page < targetPages; page++) {
      armListDeadline(gen, reqGen, abort)
      const result = await source.list(cursor, abort.signal)
      if (!isActiveScope(gen) || reqGen !== listGen || !state.open) {
        if (listAbort === abort) {
          listAbort = null
          clearLoadingTimer()
        }
        return
      }
      options.onAccess?.(result)
      if (!isActiveScope(gen) || reqGen !== listGen || !state.open) {
        if (listAbort === abort) {
          listAbort = null
          clearLoadingTimer()
        }
        return
      }

      if (!result.ok) {
        if (listAbort === abort) {
          listAbort = null
          clearLoadingTimer()
        }
        if (isAccessDenial(result)) return
        const keepRows = state.items.length > 0
        update({
          status: keepRows ? 'ready' : 'error',
          loadError: {
            message: SAVED_LIST_LOAD_FAILURE_MESSAGE,
            retryable: isRetryableFailure(result),
          },
        })
        return
      }

      for (const item of result.data.items) {
        if (!seen.has(item.message.id)) {
          seen.add(item.message.id)
          collected.push(item)
        }
      }
      lastCursor = result.data.next_cursor
      lastUnavailableCount = result.data.unavailable_count
      fetchedPages = page + 1
      if (lastCursor === null) break
      cursor = lastCursor
    }

    if (listAbort === abort) {
      listAbort = null
      clearLoadingTimer()
    }
    loadedPageCount = Math.max(1, fetchedPages)
    const nextSavedIds = state.idsLoaded
      ? state.savedIds
      : new Set([...state.savedIds, ...collected.map(it => it.message.id)])
    update({
      status: 'ready',
      items: collected,
      nextCursor: lastCursor,
      unavailableCount: lastUnavailableCount,
      savedIds: nextSavedIds,
      loadError: null,
      loadMoreError: null,
    })
  }

  function clearResolvedContext() {
    ++contextGen
    for (const ctrl of contextAborts.keys()) ctrl.abort()
    contextAborts.clear()
    attemptedChannels.clear()
    attemptedTopics.clear()
    if (state.resolvedChannelNames.size > 0 || state.resolvedTopicNames.size > 0) {
      update({
        resolvedChannelNames: new Map<string, string>(),
        resolvedTopicNames: new Map<string, string>(),
      })
    }
  }

  function dropResolvedContext(channelIds: Iterable<string>) {
    const targetIds = new Set(channelIds)
    if (targetIds.size === 0) return
    for (const [ctrl, cid] of [...contextAborts.entries()]) {
      if (targetIds.has(cid)) {
        ctrl.abort()
        contextAborts.delete(ctrl)
      }
    }
    let removedChannelName = false
    let removedTopicName = false
    let nextResolvedChannels: Map<string, string> | null = null
    let nextResolvedTopics: Map<string, string> | null = null
    for (const channelId of targetIds) {
      attemptedChannels.delete(channelId)
      if (state.resolvedChannelNames.has(channelId)) {
        nextResolvedChannels ??= new Map(state.resolvedChannelNames)
        nextResolvedChannels.delete(channelId)
        removedChannelName = true
      }
      const prefix = `${channelId}:`
      for (const key of [...attemptedTopics]) {
        if (key.startsWith(prefix)) attemptedTopics.delete(key)
      }
      for (const key of state.resolvedTopicNames.keys()) {
        if (key.startsWith(prefix)) {
          nextResolvedTopics ??= new Map(state.resolvedTopicNames)
          nextResolvedTopics.delete(key)
          removedTopicName = true
        }
      }
    }
    if (removedChannelName || removedTopicName) {
      update({
        ...(removedChannelName && nextResolvedChannels ? { resolvedChannelNames: nextResolvedChannels } : {}),
        ...(removedTopicName && nextResolvedTopics ? { resolvedTopicNames: nextResolvedTopics } : {}),
      })
    }
  }

  function refetchAll() {
    if (closed || unavailable || !activated) return
    void refreshIds()
    if (state.open) {
      void refreshList(state.items.length === 0 && (state.status === 'idle' || state.status === 'error' || state.status === 'loading'))
    }
  }

  async function mutate(kind: 'save' | 'unsave', channelId: string, messageId: string): Promise<boolean> {
    if (closed || unavailable || state.pendingIds.has(messageId)) return false
    activated = true
    const gen = scopeGen
    const nextPending = new Set(state.pendingIds)
    nextPending.add(messageId)
    update({
      pendingIds: nextPending,
      actionError: null,
      clearUnavailableNotice: null,
    })

    const abort = new AbortController()
    mutationAborts.add(abort)
    const result = kind === 'save'
      ? await source.save(channelId, messageId, abort.signal)
      : await source.unsave(channelId, messageId, abort.signal)
    mutationAborts.delete(abort)

    if (!isActiveScope(gen)) return false
    options.onAccess?.(result)
    if (!isActiveScope(gen)) return false

    const afterPending = new Set(state.pendingIds)
    afterPending.delete(messageId)

    if (result.ok) {
      const nextSavedIds = new Set(state.savedIds)
      if (kind === 'save') nextSavedIds.add(messageId)
      else nextSavedIds.delete(messageId)
      const nextItems = kind === 'unsave'
        ? state.items.filter(it => it.message.id !== messageId)
        : state.items
      update({
        pendingIds: afterPending,
        savedIds: nextSavedIds,
        items: nextItems,
        actionError: null,
      })
      refetchAll()
      return true
    }

    if (isAccessDenial(result)) {
      update({ pendingIds: afterPending })
      return false
    }

    const mapped = kind === 'save'
      ? mapSaveError(result)
      : { message: mapUnsaveError(result) }
    update({
      pendingIds: afterPending,
      actionError: {
        channelId,
        messageId,
        message: mapped.message,
        ...(mapped.isLimit ? { isLimit: true } : {}),
      },
    })
    // Refetch after own write (including unknown outcomes and limit/deleted responses).
    refetchAll()
    return false
  }

  return {
    get: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    isActivated: () => activated,
    isSaved: (messageId: string) => state.savedIds.has(messageId),
    isPending: (messageId: string) => state.pendingIds.has(messageId),

    /** Lazy post-first-paint fetch of saved Message ids; never called on the first-display path. */
    loadAfterFirstPaint() {
      if (closed || unavailable || activated || state.idsLoaded || idsInFlight) return
      schedulePaintTask(false)
    },

    openView() {
      if (closed || unavailable) return
      update({
        open: true,
        status: state.items.length === 0 ? 'loading' : state.status,
        loadError: null,
        loadMoreError: null,
        actionError: null,
        clearUnavailableNotice: null,
        clearUnavailableError: null,
      })
      if (!activated) {
        schedulePaintTask(true)
        return
      }
      void refreshIds()
      void refreshList(state.items.length === 0)
    },

    closeView() {
      if (!state.open) return
      pendingOpenFetch = false
      if (!pendingIdsFetch) clearPendingPaint()
      clearLoadingTimer()
      clearLoadMoreTimer()
      loadedPageCount = 1
      ++listGen
      ++loadMoreGen
      listAbort?.abort(); listAbort = null
      loadMoreAbort?.abort(); loadMoreAbort = null
      update({
        open: false,
        clearUnavailableNotice: null,
        clearUnavailableError: null,
      })
    },

    retryList() {
      if (closed || unavailable || !state.open) return
      attemptedChannels.clear()
      attemptedTopics.clear()
      void refreshIds()
      void refreshList(state.items.length === 0)
    },

    async loadMore(): Promise<void> {
      if (closed || unavailable || !state.open) return
      if (state.nextCursor === null || state.status === 'loading' || state.status === 'loading-more') return
      const gen = scopeGen
      const reqListGen = listGen
      const reqMoreGen = ++loadMoreGen
      loadMoreAbort?.abort()
      clearLoadMoreTimer()
      const abort = new AbortController()
      loadMoreAbort = abort
      update({ status: 'loading-more', loadMoreError: null })
      armLoadMoreDeadline(gen, reqListGen, reqMoreGen, abort)

      const result = await source.list(state.nextCursor, abort.signal)
      if (loadMoreAbort === abort) {
        loadMoreAbort = null
        clearLoadMoreTimer()
      }
      if (!isActiveScope(gen) || reqListGen !== listGen || reqMoreGen !== loadMoreGen || !state.open) return
      options.onAccess?.(result)
      if (!isActiveScope(gen) || reqListGen !== listGen || reqMoreGen !== loadMoreGen || !state.open) return

      if (!result.ok) {
        if (isAccessDenial(result)) return
        const invalidCursor = result.kind === 'http' && result.status === 400
        update({
          status: 'ready',
          loadMoreError: {
            message: invalidCursor ? SAVED_INVALID_CURSOR_MESSAGE : SAVED_LOAD_MORE_FAILURE_MESSAGE,
            retryable: invalidCursor || isRetryableFailure(result),
            ...(invalidCursor ? { invalidCursor: true } : {}),
          },
        })
        return
      }

      loadedPageCount++
      const seen = new Set(state.items.map(it => it.message.id))
      const appended = result.data.items.filter(it => !seen.has(it.message.id))
      update({
        status: 'ready',
        items: [...state.items, ...appended],
        nextCursor: result.data.next_cursor,
        unavailableCount: result.data.unavailable_count,
        loadMoreError: null,
      })
    },

    resolveMissingContext(
      channelIds: readonly string[],
      topics: readonly { channelId: string; topicId: string }[],
    ) {
      if (closed || unavailable || !state.open) return
      const gen = scopeGen
      const reqContextGen = contextGen

      if (source.getChannel) {
        const getChannel = source.getChannel
        for (const channelId of channelIds) {
          if (state.resolvedChannelNames.has(channelId) || attemptedChannels.has(channelId)) continue
          attemptedChannels.add(channelId)
          const abort = new AbortController()
          contextAborts.set(abort, channelId)
          void getChannel(channelId, abort.signal).then(result => {
            contextAborts.delete(abort)
            if (!isActiveScope(gen) || reqContextGen !== contextGen || abort.signal.aborted) return
            options.onAccess?.(result)
            if (!isActiveScope(gen) || reqContextGen !== contextGen || abort.signal.aborted || !result.ok) return
            if (state.resolvedChannelNames.get(channelId) === result.data.name) return
            const next = new Map(state.resolvedChannelNames)
            next.set(channelId, result.data.name)
            update({ resolvedChannelNames: next })
          })
        }
      }

      if (source.getTopicSummary) {
        const getTopicSummary = source.getTopicSummary
        for (const { channelId, topicId } of topics) {
          const key = `${channelId}:${topicId}`
          if (state.resolvedTopicNames.has(key) || attemptedTopics.has(key)) continue
          attemptedTopics.add(key)
          const abort = new AbortController()
          contextAborts.set(abort, channelId)
          void getTopicSummary(channelId, topicId, abort.signal).then(result => {
            contextAborts.delete(abort)
            if (!isActiveScope(gen) || reqContextGen !== contextGen || abort.signal.aborted) return
            options.onAccess?.(result)
            if (!isActiveScope(gen) || reqContextGen !== contextGen || abort.signal.aborted || !result.ok) return
            if (state.resolvedTopicNames.get(key) === result.data.topic.name) return
            const next = new Map(state.resolvedTopicNames)
            next.set(key, result.data.topic.name)
            update({ resolvedTopicNames: next })
          })
        }
      }
    },

    save(channelId: string, messageId: string) {
      return mutate('save', channelId, messageId)
    },

    unsave(channelId: string, messageId: string) {
      return mutate('unsave', channelId, messageId)
    },

    toggleSave(channelId: string, messageId: string) {
      return mutate(state.savedIds.has(messageId) ? 'unsave' : 'save', channelId, messageId)
    },

    dismissActionError() {
      if (state.actionError) update({ actionError: null })
    },

    async clearUnavailable(): Promise<boolean> {
      if (closed || unavailable || state.clearingUnavailable) return false
      activated = true
      const gen = scopeGen
      const reqGen = ++clearGen
      clearAbort?.abort()
      const abort = new AbortController()
      clearAbort = abort
      update({
        clearingUnavailable: true,
        clearUnavailableNotice: null,
        clearUnavailableError: null,
      })

      const result = await source.clearUnavailable(abort.signal)
      if (clearAbort === abort) clearAbort = null
      if (!isActiveScope(gen) || reqGen !== clearGen) return false
      options.onAccess?.(result)
      if (!isActiveScope(gen) || reqGen !== clearGen) return false

      if (!result.ok) {
        if (isAccessDenial(result)) {
          update({ clearingUnavailable: false })
          return false
        }
        update({
          clearingUnavailable: false,
          clearUnavailableError: mapClearUnavailableError(result),
        })
        refetchAll()
        return false
      }

      update({
        clearingUnavailable: false,
        unavailableCount: 0,
        clearUnavailableNotice: formatClearedUnavailableNotice(result.data.removed),
        clearUnavailableError: null,
        actionError: state.actionError?.isLimit ? null : state.actionError,
      })
      refetchAll()
      return true
    },

    /** Refetch trigger: WS ready. */
    ready() {
      clearResolvedContext()
      refetchAll()
    },

    /** Refetch trigger: history reset / reconnect generation change. */
    resetHistory() {
      clearResolvedContext()
      refetchAll()
    },

    /** Refetch trigger: Channel list or DM list changed. */
    onChannelListChanged(changedChannelIds?: readonly string[]) {
      if (closed || unavailable) return
      if (changedChannelIds && changedChannelIds.length > 0) {
        dropResolvedContext(changedChannelIds)
      }
      refetchAll()
    },

    /** Refetch trigger: Channel access revoked. Immediately removes that Channel's items. */
    onChannelRevoked(channelId: string) {
      if (closed || unavailable) return
      attemptedChannels.delete(channelId)
      const nextResolvedChannels = new Map(state.resolvedChannelNames)
      const removedChannelName = nextResolvedChannels.delete(channelId)
      const nextResolvedTopics = new Map(state.resolvedTopicNames)
      let removedTopicName = false
      const prefix = `${channelId}:`
      for (const key of [...attemptedTopics]) {
        if (key.startsWith(prefix)) attemptedTopics.delete(key)
      }
      for (const key of [...nextResolvedTopics.keys()]) {
        if (key.startsWith(prefix)) {
          nextResolvedTopics.delete(key)
          removedTopicName = true
        }
      }
      const removedIds = new Set<string>()
      const remainingItems = state.items.filter(it => {
        if (it.message.channel_id === channelId) {
          removedIds.add(it.message.id)
          return false
        }
        return true
      })
      if (removedIds.size > 0 || removedChannelName || removedTopicName) {
        const nextSavedIds = new Set(state.savedIds)
        for (const id of removedIds) nextSavedIds.delete(id)
        update({
          items: remainingItems,
          savedIds: nextSavedIds,
          ...(removedChannelName ? { resolvedChannelNames: nextResolvedChannels } : {}),
          ...(removedTopicName ? { resolvedTopicNames: nextResolvedTopics } : {}),
        })
      }
      refetchAll()
    },

    /** Observed Delete (C-rules): immediately removes the deleted Message and invalidates pending reads. */
    onMessageDeleted(messageId: string) {
      if (closed || unavailable) return
      const hadId = state.savedIds.has(messageId)
      const hadItem = state.items.some(it => it.message.id === messageId)
      const hadIdsInFlight = idsInFlight
      const hadListInFlight = listAbort !== null
      const hadLoadMoreInFlight = loadMoreAbort !== null
      const hadInFlight = hadIdsInFlight || hadListInFlight || hadLoadMoreInFlight
      if (!hadId && !hadItem && !hadInFlight) return

      if (hadInFlight) {
        ++idsGen
        ++listGen
        ++loadMoreGen
        clearLoadingTimer()
        clearLoadMoreTimer()
        idsAbort?.abort(); idsAbort = null; idsInFlight = false
        listAbort?.abort(); listAbort = null
        loadMoreAbort?.abort(); loadMoreAbort = null
      }

      if (hadId || hadItem || state.status === 'loading-more') {
        const nextSavedIds = new Set(state.savedIds)
        nextSavedIds.delete(messageId)
        update({
          savedIds: nextSavedIds,
          items: hadItem ? state.items.filter(it => it.message.id !== messageId) : state.items,
          ...(state.status === 'loading-more' ? { status: 'ready' as const } : {}),
        })
      }

      if (hadInFlight) {
        if (hadIdsInFlight || activated) void refreshIds()
        if (state.open && (hadListInFlight || hadLoadMoreInFlight)) {
          void refreshList(state.status === 'loading' || state.items.length === 0)
        }
      }
    },

    /** Resets and fences all in-flight requests when switching Organizations. */
    switchOrganization(nextOrganizationId: string, nextApi?: SavedMessagesApi) {
      if (closed) return
      abortAll()
      scopeGen++
      idsGen++
      listGen++
      loadMoreGen++
      clearGen++
      contextGen++
      unavailable = false
      activated = false
      loadedPageCount = 1
      currentOrgId = nextOrganizationId
      source = nextApi ?? savedMessagesApi(nextOrganizationId)
      state = emptyState(nextOrganizationId)
      emit()
    },

    markUnavailable() {
      if (unavailable) return
      unavailable = true
      abortAll()
      scopeGen++
      emit()
    },

    close() {
      if (closed) return
      closed = true
      abortAll()
      scopeGen++
      listeners.clear()
    },
  }
}

export type SavedMessagesController = ReturnType<typeof createSavedMessages>
