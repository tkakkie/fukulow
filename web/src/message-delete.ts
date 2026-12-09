import type {
  DeleteMessageRequest,
  Message,
  MessageMutationResponse,
  Result,
} from './api'
import {
  CHANNEL_ARCHIVED_DELETE_ERROR,
  deleteErrorMessage,
  MESSAGE_ALREADY_DELETED,
  MESSAGE_CONFLICT_FETCH_FAILED,
  MESSAGE_UPDATED_WHILE_DELETING,
} from './message-mutation-errors'
import {
  checkMutationValidity,
  DEFAULT_MUTATION_TIMEOUT_MS,
  isMutationTargetDeleted,
  isStaleMutationResponse,
  mutationHistoryObservation,
  type FetchCurrentMessageApi,
  type MessageMutationSync,
} from './message-mutation-validity'
import { messageWritesEnabled as defaultWritesEnabled } from './message-writes'
import type { AccessLifetime } from './protocol-types'
import { createRequestDeadlines } from './request-deadlines'

export type MessageDeleteApi = (
  channelId: string,
  messageId: string,
  body: DeleteMessageRequest,
) => Promise<Result<MessageMutationResponse>>

export type MessageDeleteTarget = Pick<Message, 'id' | 'version' | 'body' | 'deleted'> & {
  created_seq?: number
}

export type MessageDeleteState = {
  channelId: string
  messageId: string
  expectedVersion: number
  body: string
  senderName: string
  busy: boolean
  error: string | null
  versionConflict: boolean
  conflictUnresolved: boolean
  alreadyDeleted: boolean
  archived: boolean
  archiveStatePending: boolean
}

export type DeleteConfirmResult =
  | { ok: true; channelId: string; messageId: string }
  | { ok: false }

export type MessageDeleteOptions = {
  api: MessageDeleteApi
  fetchMessage?: FetchCurrentMessageApi
  writesEnabled?: boolean
  requestTimeoutMs?: number
  newId?: () => string
  accessLifetime?: () => AccessLifetime
  isChannelArchived?: (channelId: string) => boolean
  isChannelArchivePending?: (channelId: string) => boolean
  isChannelRevoked?: (channelId: string) => boolean
  subscribeChannels?: (listener: () => void) => () => void
  resolveMessage?: (
    channelId: string,
    messageId: string,
  ) => MessageDeleteTarget | undefined
  onAccess?: (result: Result<unknown>) => void
}

type ActiveDelete = MessageDeleteState & {
  createdSeq: number
  operationId: string | null
  operationExpectedVersion: number | null
  historyEpoch: number
}

export function createMessageDelete(sync: MessageMutationSync, options: MessageDeleteOptions) {
  const writesEnabled = options.writesEnabled ?? defaultWritesEnabled
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS
  const newId = options.newId ?? (() => crypto.randomUUID())
  const getLifetime = options.accessLifetime ?? (() => (closed ? 'retired_organization' : 'current'))
  const deadlines = createRequestDeadlines()

  let active: ActiveDelete | null = null
  let selectedChannelId: string | null | undefined = undefined
  let requestSeq = 0
  let closed = false
  const listeners = new Set<() => void>()

  function notify() {
    for (const listener of [...listeners]) listener()
  }

  function snapshot(): MessageDeleteState | null {
    if (!active) return null
    return {
      channelId: active.channelId,
      messageId: active.messageId,
      expectedVersion: active.expectedVersion,
      body: active.body,
      senderName: active.senderName,
      busy: active.busy,
      error: active.error,
      versionConflict: active.versionConflict,
      conflictUnresolved: active.conflictUnresolved,
      alreadyDeleted: active.alreadyDeleted,
      archived: active.archived,
      archiveStatePending: active.archiveStatePending,
    }
  }

  function resolveCurrentMessage(channelId: string, messageId: string) {
    const fromSync = sync.get().channels[channelId]?.messages.find(m => m.id === messageId)
    if (fromSync) return fromSync
    return options.resolveMessage?.(channelId, messageId)
  }

  function clearOperation(del: ActiveDelete): void {
    del.operationId = null
    del.operationExpectedVersion = null
  }

  function markAlreadyDeleted(del: ActiveDelete): boolean {
    if (del.alreadyDeleted && del.body === '' && del.senderName === '') return false
    del.alreadyDeleted = true
    del.versionConflict = false
    del.conflictUnresolved = false
    del.body = ''
    del.senderName = ''
    del.error = MESSAGE_ALREADY_DELETED
    clearOperation(del)
    return true
  }

  function checkActiveValidity() {
    if (!active) return 'closed' as const
    return checkMutationValidity({
      closed,
      lifetime: getLifetime(),
      syncState: sync.get(),
      channelId: active.channelId,
      historyEpoch: active.historyEpoch,
      selectedChannelId,
      isChannelRevoked: options.isChannelRevoked,
      isChannelArchived: options.isChannelArchived,
    })
  }

  function applyLiveMessageUpdate(current: MessageDeleteTarget): boolean {
    if (!active || active.messageId !== current.id) return false
    if (current.deleted) {
      return markAlreadyDeleted(active)
    }
    if (active.alreadyDeleted) return false
    if (current.version > active.expectedVersion) {
      active.expectedVersion = current.version
      active.body = current.body ?? ''
      active.versionConflict = true
      active.conflictUnresolved = false
      active.error = MESSAGE_UPDATED_WHILE_DELETING
      clearOperation(active)
      return true
    }
    return false
  }

  function reconcileState(): void {
    if (closed || !active) return
    const archiveStatePending = options.isChannelArchivePending?.(active.channelId) ?? false
    let changed = archiveStatePending !== active.archiveStatePending
    active.archiveStatePending = archiveStatePending
    const invalid = checkActiveValidity()
    if (invalid !== null) {
      if (invalid === 'channel_archived') {
        if (active.busy) {
          requestSeq++
          deadlines.cancel()
          active.busy = false
          changed = true
        }
        clearOperation(active)
        if (!active.archived) {
          active.archived = true
          if (!active.alreadyDeleted) active.error = CHANNEL_ARCHIVED_DELETE_ERROR
          changed = true
        }
        const current = resolveCurrentMessage(active.channelId, active.messageId)
        if (isMutationTargetDeleted(sync, active.channelId, active.messageId, current) && markAlreadyDeleted(active)) {
          changed = true
        }
        if (changed) notify()
        return
      }
      requestSeq++
      deadlines.cancel()
      active = null
      notify()
      return
    }
    if (active.archived) {
      active.archived = false
      if (active.error === CHANNEL_ARCHIVED_DELETE_ERROR) active.error = null
      changed = true
    }
    const current = resolveCurrentMessage(active.channelId, active.messageId)
    if (isMutationTargetDeleted(sync, active.channelId, active.messageId, current)) {
      if (markAlreadyDeleted(active)) changed = true
    } else if (current && applyLiveMessageUpdate(current)) {
      changed = true
    }
    if (changed) notify()
  }

  const unsubscribeSync = sync.subscribe(reconcileState)
  const unsubscribeChannels = options.subscribeChannels?.(reconcileState)

  function open(
    channelId: string,
    message: MessageDeleteTarget,
    senderName: string,
  ): boolean {
    if (!writesEnabled || closed || message.deleted) return false
    if (options.isChannelArchived?.(channelId) || options.isChannelRevoked?.(channelId)) return false
    if (active?.busy) return false
    requestSeq++
    deadlines.cancel()
    active = {
      channelId,
      messageId: message.id,
      createdSeq: message.created_seq ?? 0,
      expectedVersion: message.version,
      body: message.body ?? '',
      senderName,
      busy: false,
      error: null,
      versionConflict: false,
      conflictUnresolved: false,
      alreadyDeleted: false,
      archived: false,
      archiveStatePending: options.isChannelArchivePending?.(channelId) ?? false,
      operationId: null,
      operationExpectedVersion: null,
      historyEpoch: sync.get().historyEpoch,
    }
    notify()
    return true
  }

  function cancel(): boolean {
    if (!active) return false
    requestSeq++
    deadlines.cancel()
    active = null
    notify()
    return true
  }

  function observeMessage(channelId: string, message: MessageDeleteTarget): void {
    if (!active || active.channelId !== channelId || active.messageId !== message.id) return
    if (applyLiveMessageUpdate(message)) notify()
  }

  function onNavigate(channelId: string | undefined): void {
    selectedChannelId = channelId ?? null
    if (!active) return
    if (active.channelId !== channelId) {
      requestSeq++
      deadlines.cancel()
      active = null
      notify()
    }
  }

  async function confirm(): Promise<DeleteConfirmResult> {
    if (
      !writesEnabled ||
      closed ||
      !active ||
      active.busy ||
      active.alreadyDeleted ||
      active.conflictUnresolved ||
      active.archived ||
      options.isChannelArchivePending?.(active.channelId)
    ) {
      return { ok: false }
    }

    const preInvalid = checkActiveValidity()
    if (preInvalid !== null) {
      if (preInvalid === 'channel_archived') {
        active.archived = true
        active.error = CHANNEL_ARCHIVED_DELETE_ERROR
        notify()
      } else {
        requestSeq++
        deadlines.cancel()
        active = null
        notify()
      }
      return { ok: false }
    }

    const expectedVersion = active.expectedVersion
    const reuseId = active.operationId !== null && active.operationExpectedVersion === expectedVersion
    const operationId = reuseId ? active.operationId! : newId()
    active.operationId = operationId
    active.operationExpectedVersion = expectedVersion

    const syncState = sync.get()
    const startEpoch = syncState.historyEpoch
    const issue = sync.historyIssue()
    const channelId = active.channelId
    const messageId = active.messageId
    const createdSeq = active.createdSeq
    const token = ++requestSeq
    const body: DeleteMessageRequest = {
      operation_id: operationId,
      expected_version: expectedVersion,
      ...(syncState.historyGeneration ? { history_generation: syncState.historyGeneration } : {}),
    }

    active.busy = true
    active.error = null
    notify()

    let rawPromise: Promise<Result<MessageMutationResponse>>
    try {
      rawPromise = options.api(channelId, messageId, body)
    } catch {
      rawPromise = Promise.resolve({ ok: false, kind: 'network' })
    }
    const apiPromise = rawPromise
      .catch((): Result<MessageMutationResponse> => ({ ok: false, kind: 'network' }))
      .then(res => {
        if (!res.ok) options.onAccess?.(res)
        return res
      })

    const result = await deadlines.wait(
      apiPromise,
      { ok: false, kind: 'network' } as Result<MessageMutationResponse>,
      { timeoutMs: requestTimeoutMs },
    )

    const lifetime = getLifetime()
    const decision = sync.observeHistoryResult(mutationHistoryObservation(result), issue, lifetime)

    if (
      closed ||
      lifetime !== 'current' ||
      token !== requestSeq ||
      !active ||
      active.channelId !== channelId ||
      active.messageId !== messageId
    ) {
      return { ok: false }
    }

    if (decision === 'reset') {
      requestSeq++
      active = null
      notify()
      return { ok: false }
    }

    if (isStaleMutationResponse(decision, sync, issue, startEpoch)) {
      active.busy = false
      notify()
      return { ok: false }
    }

    const postInvalid = checkActiveValidity()
    if (result.ok) {
      await sync.settleHistory(channelId, [result.data.message])
      if (closed || token !== requestSeq) return { ok: true, channelId, messageId }
      active = null
      notify()
      return { ok: true, channelId, messageId }
    }

    if (postInvalid !== null) {
      if (postInvalid === 'channel_archived') {
        active.busy = false
        active.archived = true
        active.error = CHANNEL_ARCHIVED_DELETE_ERROR
      } else {
        active = null
      }
      notify()
      return { ok: false }
    }

    const isRetryable =
      (result.kind === 'network' && result.error !== 'message_writes_disabled') ||
      (result.kind === 'http' && (result.status === 429 || result.status >= 500 || result.status === 408))
    if (!isRetryable) {
      clearOperation(active)
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'message_deleted') {
      active.busy = false
      markAlreadyDeleted(active)
      notify()
      return { ok: false }
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'version_conflict') {
      const latest = resolveCurrentMessage(channelId, messageId)
      if (isMutationTargetDeleted(sync, channelId, messageId, latest)) {
        active.busy = false
        markAlreadyDeleted(active)
        notify()
        return { ok: false }
      }
      if (latest && latest.version > expectedVersion) {
        active.busy = false
        active.expectedVersion = latest.version
        active.body = latest.body ?? ''
        active.versionConflict = true
        active.conflictUnresolved = false
        active.error = deleteErrorMessage(result)
        notify()
        return { ok: false }
      }
      active.versionConflict = true
      active.conflictUnresolved = true
      if (options.fetchMessage && createdSeq > 0) {
        notify()
        const isCurrentRequest = () =>
          !closed &&
          getLifetime() === 'current' &&
          token === requestSeq &&
          active?.channelId === channelId &&
          active?.messageId === messageId
        const fetched = await deadlines.wait(
          Promise.resolve()
            .then(() =>
              options.fetchMessage!(
                channelId,
                messageId,
                createdSeq,
                sync.get().historyGeneration,
                isCurrentRequest,
              ),
            )
            .catch((): Result<Message> => ({ ok: false, kind: 'network' })),
          { ok: false, kind: 'network' } as Result<Message>,
          { timeoutMs: requestTimeoutMs },
        )
        if (!isCurrentRequest() || !active) {
          return { ok: false }
        }
        active.busy = false
        if (checkActiveValidity() !== null) {
          active = null
          notify()
          return { ok: false }
        }
        if (!active.alreadyDeleted) {
          const latest = resolveCurrentMessage(channelId, messageId)
          if (isMutationTargetDeleted(sync, channelId, messageId, latest)) {
            markAlreadyDeleted(active)
          } else if (fetched.ok) {
            if (fetched.data.deleted) {
              markAlreadyDeleted(active)
            } else if (fetched.data.version > active.expectedVersion) {
              active.expectedVersion = fetched.data.version
              active.body = fetched.data.body ?? ''
              active.versionConflict = true
              active.conflictUnresolved = false
              active.error = deleteErrorMessage(result)
              clearOperation(active)
            } else if (active.conflictUnresolved) {
              active.error = MESSAGE_CONFLICT_FETCH_FAILED
            }
          } else if (active.conflictUnresolved) {
            active.error = MESSAGE_CONFLICT_FETCH_FAILED
          }
        }
        notify()
        return { ok: false }
      }
      active.busy = false
      active.error = deleteErrorMessage(result)
      notify()
      return { ok: false }
    }

    active.busy = false
    active.error = deleteErrorMessage(result)
    notify()
    return { ok: false }
  }

  function close(): void {
    closed = true
    requestSeq++
    deadlines.cancel()
    unsubscribeSync()
    unsubscribeChannels?.()
    active = null
    listeners.clear()
  }

  return {
    writesEnabled,
    get: snapshot,
    open,
    confirm,
    cancel,
    observeMessage,
    onNavigate,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close,
  }
}

export type MessageDeleteController = ReturnType<typeof createMessageDelete>
