import {
  historyObservation,
  type DeleteMessageRequest,
  type Message,
  type MessageMutationResponse,
  type Result,
} from './api'
import type { MessageMutationSync } from './message-edit'
import {
  deleteErrorMessage,
  MESSAGE_ALREADY_DELETED,
  MESSAGE_UPDATED_WHILE_DELETING,
} from './message-mutation-errors'
import { messageWritesEnabled as defaultWritesEnabled } from './message-writes'
import type { AccessLifetime } from './protocol-types'

export type MessageDeleteApi = (
  channelId: string,
  messageId: string,
  body: DeleteMessageRequest,
) => Promise<Result<MessageMutationResponse>>

export type MessageDeleteState = {
  channelId: string
  messageId: string
  expectedVersion: number
  body: string
  senderName: string
  busy: boolean
  error: string | null
  versionConflict: boolean
  alreadyDeleted: boolean
}

export type DeleteConfirmResult =
  | { ok: true; channelId: string; messageId: string }
  | { ok: false }

export type MessageDeleteOptions = {
  api: MessageDeleteApi
  writesEnabled?: boolean
  newId?: () => string
  accessLifetime?: () => AccessLifetime
  resolveMessage?: (
    channelId: string,
    messageId: string,
  ) => Pick<Message, 'id' | 'version' | 'body' | 'deleted'> | undefined
  onAccess?: (result: Result<unknown>) => void
}

type ActiveDelete = MessageDeleteState & {
  operationId: string | null
  operationExpectedVersion: number | null
  historyEpoch: number
}

export function createMessageDelete(sync: MessageMutationSync, options: MessageDeleteOptions) {
  const writesEnabled = options.writesEnabled ?? defaultWritesEnabled
  const newId = options.newId ?? (() => crypto.randomUUID())
  const getLifetime = options.accessLifetime ?? (() => (closed ? 'retired_organization' : 'current'))

  let active: ActiveDelete | null = null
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
      alreadyDeleted: active.alreadyDeleted,
    }
  }

  function resolveCurrentMessage(channelId: string, messageId: string) {
    const fromSync = sync.get().channels[channelId]?.messages.find(m => m.id === messageId)
    if (fromSync) return fromSync
    return options.resolveMessage?.(channelId, messageId)
  }

  function applyLiveMessageUpdate(current: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>): boolean {
    if (!active || active.messageId !== current.id) return false
    if (current.deleted) {
      if (active.alreadyDeleted) return false
      active.alreadyDeleted = true
      active.versionConflict = false
      active.error = MESSAGE_ALREADY_DELETED
      active.operationId = null
      active.operationExpectedVersion = null
      return true
    }
    if (current.version > active.expectedVersion) {
      active.expectedVersion = current.version
      active.body = current.body ?? ''
      active.versionConflict = true
      active.error = MESSAGE_UPDATED_WHILE_DELETING
      active.operationId = null
      active.operationExpectedVersion = null
      return true
    }
    return false
  }

  const unsubscribeSync = sync.subscribe(() => {
    if (closed || !active) return
    const syncState = sync.get()
    if (
      !syncState.running ||
      syncState.organization === 'unavailable' ||
      syncState.historyEpoch !== active.historyEpoch ||
      syncState.channels[active.channelId]?.state === 'unavailable'
    ) {
      requestSeq++
      active = null
      notify()
      return
    }
    const current = resolveCurrentMessage(active.channelId, active.messageId)
    if (current && applyLiveMessageUpdate(current)) notify()
  })

  function open(
    channelId: string,
    message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>,
    senderName: string,
  ): boolean {
    if (!writesEnabled || closed || message.deleted) return false
    if (active?.busy) return false
    requestSeq++
    active = {
      channelId,
      messageId: message.id,
      expectedVersion: message.version,
      body: message.body ?? '',
      senderName,
      busy: false,
      error: null,
      versionConflict: false,
      alreadyDeleted: false,
      operationId: null,
      operationExpectedVersion: null,
      historyEpoch: sync.get().historyEpoch,
    }
    notify()
    return true
  }

  function cancel(): boolean {
    if (!active || active.busy) return false
    requestSeq++
    active = null
    notify()
    return true
  }

  function observeMessage(channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>): void {
    if (!active || active.channelId !== channelId || active.messageId !== message.id) return
    if (applyLiveMessageUpdate(message)) notify()
  }

  function onNavigate(channelId: string | undefined): void {
    if (!active || active.busy) return
    if (active.channelId !== channelId) {
      requestSeq++
      active = null
      notify()
    }
  }

  async function confirm(): Promise<DeleteConfirmResult> {
    if (!writesEnabled || closed || !active || active.busy || active.alreadyDeleted) return { ok: false }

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
    const token = ++requestSeq
    const body: DeleteMessageRequest = {
      operation_id: operationId,
      expected_version: expectedVersion,
      ...(syncState.historyGeneration ? { history_generation: syncState.historyGeneration } : {}),
    }

    active.busy = true
    active.error = null
    notify()

    let result: Result<MessageMutationResponse>
    try {
      result = await options.api(channelId, messageId, body)
    } catch {
      result = { ok: false, kind: 'network' }
    }

    if (!result.ok) options.onAccess?.(result)
    const lifetime = getLifetime()
    const decision = sync.observeHistoryResult(historyObservation(result), issue, lifetime)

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
      active.busy = false
      active.operationId = null
      active.operationExpectedVersion = null
      active.historyEpoch = sync.get().historyEpoch
      if (!result.ok && result.kind === 'http' && result.status === 409 && result.error === 'history_generation_changed') {
        active.error = deleteErrorMessage(result)
      }
      notify()
      return { ok: false }
    }

    if (decision === 'stale' || decision === 'ignored' || sync.get().historyEpoch !== startEpoch) {
      active.busy = false
      notify()
      return { ok: false }
    }

    if (result.ok) {
      await sync.settleHistory(channelId, [result.data.message])
      if (closed || token !== requestSeq) return { ok: true, channelId, messageId }
      active = null
      notify()
      return { ok: true, channelId, messageId }
    }

    active.busy = false
    const isRetryable =
      (result.kind === 'network' && result.error !== 'message_writes_disabled') ||
      (result.kind === 'http' && (result.status === 429 || result.status >= 500 || result.status === 408))
    if (!isRetryable) {
      active.operationId = null
      active.operationExpectedVersion = null
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'message_deleted') {
      active.alreadyDeleted = true
      active.versionConflict = false
      active.error = MESSAGE_ALREADY_DELETED
    } else if (result.kind === 'http' && result.status === 409 && result.error === 'version_conflict') {
      const latest = resolveCurrentMessage(channelId, messageId)
      if (latest?.deleted) {
        active.alreadyDeleted = true
        active.versionConflict = false
        active.error = MESSAGE_ALREADY_DELETED
      } else {
        if (latest && latest.version > expectedVersion) {
          active.expectedVersion = latest.version
          active.body = latest.body ?? ''
        }
        active.versionConflict = true
        active.error = deleteErrorMessage(result)
      }
    } else {
      active.error = deleteErrorMessage(result)
    }

    notify()
    return { ok: false }
  }

  function close(): void {
    closed = true
    requestSeq++
    unsubscribeSync()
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
