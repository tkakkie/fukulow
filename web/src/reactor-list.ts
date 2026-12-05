import type { DisplayIdentity, ReactionEmoji, ReactorPage, Result } from './api'
import { reactorListError } from './reaction-errors'

export type ReactorListApi = (
  channelId: string,
  messageId: string,
  emoji: ReactionEmoji,
  cursor?: string,
  signal?: AbortSignal,
) => Promise<Result<ReactorPage>>

export type ReactorListState = Readonly<{
  open: boolean
  channelId: string | null
  messageId: string | null
  emoji: ReactionEmoji | null
  members: readonly DisplayIdentity[]
  nextCursor: string | null
  loading: boolean
  error: string | null
  retryable: boolean
}>

const INITIAL_STATE: ReactorListState = {
  open: false,
  channelId: null,
  messageId: null,
  emoji: null,
  members: [],
  nextCursor: null,
  loading: false,
  error: null,
  retryable: false,
}

export function createReactorList(options: {
  api: ReactorListApi
  onAccess?: (result: Result<unknown>) => void
}) {
  let state: ReactorListState = INITIAL_STATE
  let controller: AbortController | null = null
  let epoch = 0
  let closed = false
  const listeners = new Set<() => void>()

  function setState(next: ReactorListState) {
    state = next
    for (const listener of [...listeners]) listener()
  }

  function abortPending() {
    controller?.abort()
    controller = null
  }

  async function fetchPage(
    requestEpoch: number,
    channelId: string,
    messageId: string,
    emoji: ReactionEmoji,
    cursor?: string,
  ) {
    abortPending()
    const ac = new AbortController()
    controller = ac
    setState({
      ...state,
      loading: true,
      error: null,
      retryable: false,
    })

    let result: Result<ReactorPage>
    try {
      result = await options.api(channelId, messageId, emoji, cursor, ac.signal)
    } catch {
      result = { ok: false, kind: 'network' }
    }

    if (closed || requestEpoch !== epoch || ac.signal.aborted) return
    controller = null

    if (result.ok) {
      const merged = cursor ? [...state.members, ...result.data.members] : result.data.members
      setState({
        ...state,
        members: merged,
        nextCursor: result.data.next_cursor,
        loading: false,
        error: null,
        retryable: false,
      })
      return
    }

    options.onAccess?.(result)
    const failure = reactorListError(result)
    if (!failure.retryable) {
      setState({
        ...state,
        members: [],
        nextCursor: null,
        loading: false,
        error: failure.message,
        retryable: false,
      })
      return
    }
    setState({
      ...state,
      loading: false,
      error: failure.message,
      retryable: true,
    })
  }

  function open(channelId: string, messageId: string, emoji: ReactionEmoji): Promise<void> {
    if (closed) return Promise.resolve()
    epoch += 1
    const requestEpoch = epoch
    state = {
      open: true,
      channelId,
      messageId,
      emoji,
      members: [],
      nextCursor: null,
      loading: true,
      error: null,
      retryable: false,
    }
    return fetchPage(requestEpoch, channelId, messageId, emoji)
  }

  function loadMore(): Promise<void> {
    if (closed || !state.open || state.loading || !state.nextCursor || !state.channelId || !state.messageId || !state.emoji) {
      return Promise.resolve()
    }
    return fetchPage(epoch, state.channelId, state.messageId, state.emoji, state.nextCursor)
  }

  function retry(): Promise<void> {
    if (closed || !state.open || state.loading || !state.retryable || !state.channelId || !state.messageId || !state.emoji) {
      return Promise.resolve()
    }
    return fetchPage(epoch, state.channelId, state.messageId, state.emoji, state.members.length > 0 ? state.nextCursor ?? undefined : undefined)
  }

  function close() {
    epoch += 1
    abortPending()
    if (state.open) setState(INITIAL_STATE)
  }

  function destroy() {
    closed = true
    epoch += 1
    abortPending()
    state = INITIAL_STATE
    listeners.clear()
  }

  return {
    get: () => state,
    open,
    loadMore,
    retry,
    close,
    destroy,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}

export type ReactorListController = ReturnType<typeof createReactorList>
