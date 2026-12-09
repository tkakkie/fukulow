import {
  isOrganizationUnavailable,
  isSessionEnded,
  type ListMessagesQuery,
  type MessagePage,
  type Result,
} from './api'
import type { ChannelAccess } from './channel-access'
import { knownMessageState } from './identity-order'
import type { SearchResultTarget } from './navigation'
import { serializeNavigation, type MessageLinkTarget, type NavigationTarget } from './navigation-url'
import { createRequestDeadlines } from './request-deadlines'
import type { createSync } from './sync'

export type MessageLinkState = {
  readonly status: 'idle' | 'loading' | 'not_found' | 'error'
  readonly channelId?: string
  readonly messageId?: string
  readonly createdSeq?: number
}

export type CopyLinkDialogState = {
  readonly url: string
  readonly opener: HTMLElement | null
}

export type CopyMessageLinkRequest = {
  origin: string
  organizationId: string
  channelId: string
  messageId: string
  createdSeq: number
  deleted?: boolean
  opener?: HTMLElement | null
  isCurrent?: () => boolean
  onCopied?: () => void
  clipboard?: Pick<Clipboard, 'writeText'> | null
}

const idle: MessageLinkState = { status: 'idle' }

export type MessageLinkReads = {
  listMessages(channel: string, query: ListMessagesQuery, signal?: AbortSignal): Promise<Result<MessagePage>>
  channelUnavailable(channel: string): void
  organizationUnavailable?(): void
}

/** Builds an absolute Message link URL (`/o/{org}/c/{channel}?m={id}&s={created_seq}`). */
export function buildMessageLinkUrl(
  origin: string,
  organizationId: string,
  channelId: string,
  messageId: string,
  createdSeq: number,
): string {
  return `${origin}${serializeNavigation({
    organizationId,
    channelId,
    topicId: null,
    panel: null,
    messageLink: { messageId, createdSeq },
  })}`
}

/** Copies text via `navigator.clipboard.writeText`, returning false when unavailable or rejected. */
export async function copyTextToClipboard(
  text: string,
  clipboard?: Pick<Clipboard, 'writeText'> | null,
): Promise<boolean> {
  const target = clipboard === undefined
    ? (typeof navigator !== 'undefined' ? navigator.clipboard : undefined)
    : clipboard
  if (!target || typeof target.writeText !== 'function') return false
  try {
    await target.writeText(text)
    return true
  } catch {
    return false
  }
}

/**
 * Resolves `?m={message_id}&s={created_seq}` Message links via the existing history API
 * (`before_seq={s+1}&limit=1`), owns the clipboard copy effect, and fences late completions
 * across navigation, Organization switches, Session changes, A9, and C8/C9/C10.
 */
export function createMessageLink(
  reads: MessageLinkReads,
  channelAccess?: ChannelAccess,
  sync?: ReturnType<typeof createSync>,
) {
  let state: MessageLinkState = idle
  let copyDialog: CopyLinkDialogState | null = null
  let generation = 0
  let copyGeneration = 0
  let key = ''
  let closed = false
  let activeAbort: AbortController | null = null
  let lastRequest: {
    channelId: string
    link: MessageLinkTarget
    onResolved: (target: SearchResultTarget) => void
    isCurrent?: () => boolean
  } | null = null
  let prevSyncState = sync?.get()
  let handledHistoryEpoch: number | undefined
  const channelResetGen = new Map<string, number>()
  const deadlines = createRequestDeadlines()
  const listeners = new Set<() => void>()
  const notify = () => {
    listeners.forEach(listener => listener())
  }
  const publish = (next: MessageLinkState) => {
    state = next
    notify()
  }
  const abortActive = () => {
    activeAbort?.abort()
    activeAbort = null
  }
  const bumpChannelReset = (channelId: string) => {
    channelResetGen.set(channelId, (channelResetGen.get(channelId) ?? 0) + 1)
  }
  const invalidateToIdle = () => {
    generation++
    key = ''
    lastRequest = null
    abortActive()
    deadlines.cancel()
    if (state.status !== 'idle') publish(idle)
  }
  const restartPendingOrInvalidate = () => {
    const pending = state.status === 'loading' && activeAbort ? lastRequest : null
    if (pending && (!pending.isCurrent || pending.isCurrent()) && !isChannelBlocked(pending.channelId)) {
      generation++
      key = ''
      abortActive()
      deadlines.cancel()
      void runResolve(pending.channelId, pending.link, pending.onResolved, true, pending.isCurrent)
      return
    }
    invalidateToIdle()
  }
  const cancelCopy = () => {
    copyGeneration++
    if (copyDialog !== null) {
      copyDialog = null
      notify()
    }
  }
  const isChannelBlocked = (channelId: string) =>
    sync?.get().organization === 'unavailable' ||
    channelAccess?.isBlocked(channelId) === true ||
    sync?.get().channels[channelId]?.state === 'unavailable'

  const stopAccess = channelAccess?.subscribe(change => {
    if (closed) return
    if (change.kind === 'revoke' && state.channelId === change.channelId) {
      invalidateToIdle()
    } else if (change.kind === 'grant' && change.wasRevoked && state.channelId === change.channelId) {
      key = ''
    }
  })
  const stopInput = sync?.onInput?.(input => {
    if (closed) return
    if (input.type === 'channel_reset') {
      bumpChannelReset(input.channel)
      if (state.channelId === input.channel) invalidateToIdle()
    } else if (input.type === 'channel_unavailable') {
      if (state.channelId === input.channel) invalidateToIdle()
    }
  })
  const stopSync = sync?.subscribe(() => {
    const next = sync.get()
    const prev = prevSyncState
    prevSyncState = next
    if (closed) return
    if (next.organization === 'unavailable' || (prev?.running && !next.running)) {
      cancelCopy()
      if (state.status !== 'idle' || activeAbort) invalidateToIdle()
      return
    }
    if (prev && next.historyEpoch !== prev.historyEpoch) {
      handledHistoryEpoch = next.historyEpoch
      restartPendingOrInvalidate()
      return
    }
    const activeChannel = state.channelId
    if (activeChannel) {
      const prevCh = prev?.channels[activeChannel]
      const nextCh = next.channels[activeChannel]
      const unavailable = nextCh?.state === 'unavailable' || channelAccess?.isBlocked(activeChannel) === true
      const reset =
        (prevCh !== undefined && nextCh === undefined) ||
        (prevCh?.cursor != null && nextCh?.cursor === null) ||
        (prevCh !== undefined && nextCh !== undefined && prevCh.versionEpoch !== nextCh.versionEpoch)
      if (reset) bumpChannelReset(activeChannel)
      if (unavailable) {
        invalidateToIdle()
      } else if (reset) {
        restartPendingOrInvalidate()
      }
    }
  })

  async function runResolve(
    channelId: string,
    link: MessageLinkTarget,
    onResolved: (target: SearchResultTarget) => void,
    retry = false,
    isCurrent?: () => boolean,
  ) {
    if (closed || (isCurrent && !isCurrent())) return
    const nextKey = link.invalid
      ? `${channelId}:invalid:${link.messageId}:${link.createdSeq}`
      : `${channelId}:${link.messageId}:${link.createdSeq}`
    if (!retry && nextKey === key) {
      if (state.status === 'loading' && activeAbort && lastRequest) {
        lastRequest = { channelId, link, onResolved, isCurrent }
        return
      }
      if (lastRequest && (!lastRequest.isCurrent || lastRequest.isCurrent())) return
    }
    key = nextKey
    lastRequest = { channelId, link, onResolved, isCurrent }
    const mine = ++generation
    abortActive()
    deadlines.cancel()

    if (isChannelBlocked(channelId)) {
      lastRequest = null
      key = ''
      publish(idle)
      return
    }
    if (
      link.invalid ||
      !link.messageId ||
      /[/\s\u0000-\u001f]/.test(link.messageId) ||
      !Number.isSafeInteger(link.createdSeq) ||
      link.createdSeq < 1
    ) {
      if (isCurrent && !isCurrent()) return
      publish({ status: 'not_found', channelId, messageId: link.messageId, createdSeq: link.createdSeq })
      return
    }

    const accessGen = channelAccess?.generation(channelId)
    const startSync = sync?.get()
    const startRunning = startSync?.running === true
    const startHistoryEpoch = startSync?.historyEpoch
    const startChannelVersionEpoch = startSync?.channels[channelId]?.versionEpoch
    const startChannelResetGen = channelResetGen.get(channelId) ?? 0
    const abort = new AbortController()
    activeAbort = abort
    publish({ status: 'loading', channelId, messageId: link.messageId, createdSeq: link.createdSeq })

    const historyGeneration = startSync?.historyGeneration
    const query: ListMessagesQuery = {
      before_seq: link.createdSeq + 1,
      limit: 1,
      ...(historyGeneration ? { history_generation: historyGeneration } : {}),
    }
    let result: Result<MessagePage>
    try {
      result = await deadlines.wait(
        reads.listMessages(channelId, query, abort.signal),
        { ok: false, kind: 'network' } as Result<MessagePage>,
        { timeoutMs: 10_000 },
      )
    } finally {
      if (activeAbort === abort) activeAbort = null
    }

    const currentSync = sync?.get()
    const currentChannel = currentSync?.channels[channelId]
    const activeRequest = mine === generation ? lastRequest : null
    const activeIsCurrent = activeRequest?.isCurrent ?? isCurrent
    const activeOnResolved = activeRequest?.onResolved ?? onResolved
    if (
      closed ||
      mine !== generation ||
      (activeIsCurrent && !activeIsCurrent()) ||
      (channelAccess && (channelAccess.isBlocked(channelId) || (accessGen !== undefined && !channelAccess.isCurrent(channelId, accessGen)))) ||
      currentSync?.organization === 'unavailable' ||
      (startRunning && currentSync?.running === false) ||
      (startHistoryEpoch !== undefined && currentSync?.historyEpoch !== startHistoryEpoch) ||
      currentChannel?.state === 'unavailable' ||
      (startChannelVersionEpoch !== undefined && currentChannel?.versionEpoch !== startChannelVersionEpoch) ||
      (channelResetGen.get(channelId) ?? 0) !== startChannelResetGen
    ) {
      if (mine === generation) {
        lastRequest = null
        key = ''
        if (!closed && state.status === 'loading') publish(idle)
      }
      return
    }

    if (!result.ok) {
      if (isSessionEnded(result)) {
        lastRequest = null
        key = ''
        publish(idle)
        return
      }
      if (isOrganizationUnavailable(result)) {
        lastRequest = null
        key = ''
        reads.organizationUnavailable?.()
        publish(idle)
        return
      }
      if (result.kind === 'http' && (result.status === 403 || result.status === 404)) {
        lastRequest = null
        key = ''
        reads.channelUnavailable(channelId)
        publish(idle)
        return
      }
      publish({ status: 'error', channelId, messageId: link.messageId, createdSeq: link.createdSeq })
      return
    }

    const raw = result.data.messages[0]
    if (
      !raw ||
      raw.id !== link.messageId ||
      raw.created_seq !== link.createdSeq ||
      raw.channel_id !== channelId
    ) {
      publish({ status: 'not_found', channelId, messageId: link.messageId, createdSeq: link.createdSeq })
      return
    }
    const resolved = currentChannel ? knownMessageState(currentChannel, undefined, raw) : raw
    if (!resolved || resolved.deleted) {
      publish({ status: 'not_found', channelId, messageId: link.messageId, createdSeq: link.createdSeq })
      return
    }

    lastRequest = null
    key = ''
    publish(idle)
    activeOnResolved({
      channelId: resolved.channel_id,
      topicId: resolved.topic_id ?? null,
      replyRootId: resolved.reply_root_id ?? null,
      messageId: resolved.id,
      createdSeq: resolved.created_seq,
      source: 'link',
    })
  }

  async function copyLink(req: CopyMessageLinkRequest): Promise<'copied' | 'fallback' | 'ignored'> {
    if (
      closed ||
      req.deleted ||
      !req.organizationId ||
      !req.channelId ||
      sync?.get().organization === 'unavailable' ||
      (req.isCurrent && !req.isCurrent())
    ) {
      return 'ignored'
    }
    const mine = ++copyGeneration
    const url = buildMessageLinkUrl(req.origin, req.organizationId, req.channelId, req.messageId, req.createdSeq)
    const copied = await copyTextToClipboard(url, req.clipboard)
    if (
      closed ||
      mine !== copyGeneration ||
      sync?.get().organization === 'unavailable' ||
      (req.isCurrent && !req.isCurrent())
    ) {
      return 'ignored'
    }
    if (copied) {
      if (copyDialog !== null) {
        copyDialog = null
        notify()
      }
      req.onCopied?.()
      return 'copied'
    }
    copyDialog = { url, opener: req.opener ?? null }
    notify()
    return 'fallback'
  }

  return {
    get: () => state,
    getCopyDialog: () => copyDialog,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    sync(
      target: NavigationTarget | null,
      onResolved: (result: SearchResultTarget) => void,
      isCurrent?: () => boolean,
    ) {
      if (closed) return
      if (!target?.channelId || !target.messageLink) {
        if (key !== '' || state.status !== 'idle') {
          key = ''
          lastRequest = null
          generation++
          abortActive()
          deadlines.cancel()
          publish(idle)
        }
        return
      }
      void runResolve(target.channelId, target.messageLink, onResolved, false, isCurrent)
    },
    resolve: runResolve,
    retry() {
      if (closed || !lastRequest) return
      void runResolve(lastRequest.channelId, lastRequest.link, lastRequest.onResolved, true, lastRequest.isCurrent)
    },
    copyLink,
    dismissCopyDialog: cancelCopy,
    resetHistory() {
      if (closed) return
      if (sync && handledHistoryEpoch === sync.get().historyEpoch) {
        handledHistoryEpoch = undefined
        return
      }
      handledHistoryEpoch = undefined
      restartPendingOrInvalidate()
    },
    close() {
      closed = true
      generation++
      copyGeneration++
      key = ''
      lastRequest = null
      state = idle
      copyDialog = null
      abortActive()
      deadlines.cancel()
      stopAccess?.()
      stopInput?.()
      stopSync?.()
      listeners.clear()
    },
  }
}

export type MessageLinkController = ReturnType<typeof createMessageLink>
