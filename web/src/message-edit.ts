import {
  historyObservation,
  type EditMessageRequest,
  type Message,
  type MessageMutationResponse,
  type Result,
} from './api'
import { messageBodyError } from './message-rules'
import {
  editErrorMessage,
  MESSAGE_DELETED_WHILE_EDITING,
} from './message-mutation-errors'
import { messageWritesEnabled as defaultWritesEnabled } from './message-writes'
import type { AccessLifetime, HistoryObservation, HistoryObservationResult, SyncView } from './protocol-types'

export type MessageEditApi = (
  channelId: string,
  messageId: string,
  body: EditMessageRequest,
) => Promise<Result<MessageMutationResponse>>

export type MessageMutationSync = {
  get(): Pick<SyncView, 'running' | 'organization' | 'historyGeneration' | 'historyEpoch' | 'channels'>
  subscribe(listener: () => void): () => void
  historyIssue(): number | undefined
  observeHistoryResult(result: HistoryObservation, issue: number | undefined, lifetime: AccessLifetime): HistoryObservationResult | undefined
  settleHistory(channel: string, messages: Message[]): Promise<unknown>
}

export type EditConflictState = {
  kind: 'updated' | 'deleted'
  currentBody: string | null
  currentVersion: number
}

export type MessageEditState = {
  channelId: string
  messageId: string
  baseVersion: number
  baseBody: string
  draft: string
  busy: boolean
  error: string | null
  conflict: EditConflictState | null
}

export type PendingEditSwitch = {
  channelId: string
  message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>
}

export type MessageEditOptions = {
  api: MessageEditApi
  writesEnabled?: boolean
  newId?: () => string
  accessLifetime?: () => AccessLifetime
  resolveMessage?: (
    channelId: string,
    messageId: string,
  ) => Pick<Message, 'id' | 'version' | 'body' | 'deleted'> | undefined
  onAccess?: (result: Result<unknown>) => void
}

type ActiveEdit = MessageEditState & {
  operationId: string | null
  operationBody: string | null
  operationExpectedVersion: number | null
  historyEpoch: number
}

export type StartEditOutcome = 'started' | 'active' | 'confirm' | 'busy' | 'blocked'

export function createMessageEdit(sync: MessageMutationSync, options: MessageEditOptions) {
  const writesEnabled = options.writesEnabled ?? defaultWritesEnabled
  const newId = options.newId ?? (() => crypto.randomUUID())
  const getLifetime = options.accessLifetime ?? (() => (closed ? 'retired_organization' : 'current'))

  let active: ActiveEdit | null = null
  let pendingSwitch: PendingEditSwitch | null = null
  let requestSeq = 0
  let closed = false
  const listeners = new Set<() => void>()

  function notify() {
    for (const listener of [...listeners]) listener()
  }

  function snapshot(): MessageEditState | null {
    if (!active) return null
    return {
      channelId: active.channelId,
      messageId: active.messageId,
      baseVersion: active.baseVersion,
      baseBody: active.baseBody,
      draft: active.draft,
      busy: active.busy,
      error: active.error,
      conflict: active.conflict ? { ...active.conflict } : null,
    }
  }

  function resolveCurrentMessage(channelId: string, messageId: string) {
    const fromSync = sync.get().channels[channelId]?.messages.find(m => m.id === messageId)
    if (fromSync) return fromSync
    return options.resolveMessage?.(channelId, messageId)
  }

  function isDirty(edit: ActiveEdit): boolean {
    if (edit.conflict?.kind === 'deleted') return false
    const reference = edit.conflict?.kind === 'updated' && edit.conflict.currentBody !== null
      ? edit.conflict.currentBody
      : edit.baseBody
    return edit.draft !== reference
  }

  function applyLiveMessageUpdate(current: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>): boolean {
    if (!active || active.messageId !== current.id) return false
    const observedVersion = active.conflict ? Math.max(active.baseVersion, active.conflict.currentVersion) : active.baseVersion
    if (current.deleted) {
      if (active.conflict?.kind === 'deleted' && active.conflict.currentVersion >= current.version) return false
      active.conflict = { kind: 'deleted', currentBody: null, currentVersion: current.version }
      active.error = MESSAGE_DELETED_WHILE_EDITING
      active.operationId = null
      active.operationBody = null
      active.operationExpectedVersion = null
      return true
    }
    if (current.version > observedVersion) {
      active.conflict = { kind: 'updated', currentBody: current.body ?? '', currentVersion: current.version }
      if (active.operationExpectedVersion !== current.version) {
        active.operationId = null
        active.operationBody = null
        active.operationExpectedVersion = null
      }
      return true
    }
    return false
  }

  const unsubscribeSync = sync.subscribe(() => {
    if (closed || !active) return
    const syncState = sync.get()
    let changed = false
    if (!syncState.running || syncState.organization === 'unavailable' || syncState.historyEpoch !== active.historyEpoch) {
      requestSeq++
      if (active.busy) {
        active.busy = false
        changed = true
      }
      active.operationId = null
      active.operationBody = null
      active.operationExpectedVersion = null
      active.historyEpoch = syncState.historyEpoch
      if (!isDirty(active)) {
        active = null
        pendingSwitch = null
        notify()
        return
      }
    }
    const channel = syncState.channels[active.channelId]
    if (channel?.state === 'unavailable') {
      requestSeq++
      if (active.busy) {
        active.busy = false
        changed = true
      }
      if (!isDirty(active)) {
        active = null
        pendingSwitch = null
        notify()
        return
      }
    }
    const current = resolveCurrentMessage(active.channelId, active.messageId)
    if (current && applyLiveMessageUpdate(current)) changed = true
    if (changed) notify()
  })

  function openNew(channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>) {
    requestSeq++
    pendingSwitch = null
    active = {
      channelId,
      messageId: message.id,
      baseVersion: message.version,
      baseBody: message.body ?? '',
      draft: message.body ?? '',
      busy: false,
      error: null,
      conflict: null,
      operationId: null,
      operationBody: null,
      operationExpectedVersion: null,
      historyEpoch: sync.get().historyEpoch,
    }
    notify()
  }

  function start(channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>): StartEditOutcome {
    if (!writesEnabled || closed || message.deleted) return 'blocked'
    if (active && active.channelId === channelId && active.messageId === message.id) return 'active'
    if (active) {
      if (active.busy) return 'busy'
      if (isDirty(active)) {
        pendingSwitch = { channelId, message }
        notify()
        return 'confirm'
      }
    }
    openNew(channelId, message)
    return 'started'
  }

  function confirmSwitch(): boolean {
    if (!writesEnabled || closed || !pendingSwitch || active?.busy) return false
    const next = pendingSwitch
    if (next.message.deleted) {
      pendingSwitch = null
      notify()
      return false
    }
    openNew(next.channelId, next.message)
    return true
  }

  function cancelSwitch(): void {
    if (!pendingSwitch) return
    pendingSwitch = null
    notify()
  }

  function setDraft(text: string): void {
    if (!active || active.busy) return
    if (active.draft === text) return
    active.draft = text
    if (active.conflict?.kind !== 'deleted') active.error = null
    if (text !== active.operationBody) {
      active.operationId = null
      active.operationBody = null
      active.operationExpectedVersion = null
    }
    notify()
  }

  function cancel(): boolean {
    if (!active || active.busy) return false
    requestSeq++
    active = null
    pendingSwitch = null
    notify()
    return true
  }

  function observeMessage(channelId: string, message: Pick<Message, 'id' | 'version' | 'body' | 'deleted'>): void {
    if (!active || active.channelId !== channelId || active.messageId !== message.id) return
    if (applyLiveMessageUpdate(message)) notify()
  }

  function onNavigate(channelId: string | undefined): void {
    if (!active || active.busy) return
    if (active.channelId !== channelId && !isDirty(active)) {
      requestSeq++
      active = null
      pendingSwitch = null
      notify()
    }
  }

  async function save(): Promise<boolean> {
    if (!writesEnabled || closed || !active || active.busy) return false
    if (active.conflict?.kind === 'deleted') return false

    const draft = active.draft
    if (!draft.trim()) {
      active.error = 'メッセージを入力してください。'
      notify()
      return false
    }
    const ruleErr = messageBodyError(draft)
    if (ruleErr !== null) {
      active.error = ruleErr
      notify()
      return false
    }

    // Unchanged body closes without sending any request.
    if (!active.conflict && draft === active.baseBody) {
      requestSeq++
      active = null
      pendingSwitch = null
      notify()
      return true
    }
    if (active.conflict?.kind === 'updated' && active.conflict.currentBody !== null && draft === active.conflict.currentBody) {
      requestSeq++
      active = null
      pendingSwitch = null
      notify()
      return true
    }

    const expectedVersion = active.conflict?.kind === 'updated' ? active.conflict.currentVersion : active.baseVersion
    const reuseId =
      active.operationId !== null &&
      active.operationBody === draft &&
      active.operationExpectedVersion === expectedVersion
    const operationId = reuseId ? active.operationId! : newId()
    active.operationId = operationId
    active.operationBody = draft
    active.operationExpectedVersion = expectedVersion

    const syncState = sync.get()
    const startEpoch = syncState.historyEpoch
    const issue = sync.historyIssue()
    const channelId = active.channelId
    const messageId = active.messageId
    const token = ++requestSeq
    const body: EditMessageRequest = {
      operation_id: operationId,
      expected_version: expectedVersion,
      body: draft,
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
      return false
    }

    if (decision === 'reset') {
      active.busy = false
      active.operationId = null
      active.operationBody = null
      active.operationExpectedVersion = null
      active.historyEpoch = sync.get().historyEpoch
      if (!result.ok && result.kind === 'http' && result.status === 409 && result.error === 'history_generation_changed') {
        active.error = editErrorMessage(result)
      }
      notify()
      return false
    }

    if (decision === 'stale' || decision === 'ignored' || sync.get().historyEpoch !== startEpoch) {
      active.busy = false
      notify()
      return false
    }

    if (result.ok) {
      await sync.settleHistory(channelId, [result.data.message])
      if (closed || token !== requestSeq) return true
      active = null
      pendingSwitch = null
      notify()
      return true
    }

    active.busy = false
    const isRetryable =
      (result.kind === 'network' && result.error !== 'message_writes_disabled') ||
      (result.kind === 'http' && (result.status === 429 || result.status >= 500 || result.status === 408))
    if (!isRetryable) {
      active.operationId = null
      active.operationBody = null
      active.operationExpectedVersion = null
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'message_deleted') {
      active.conflict = {
        kind: 'deleted',
        currentBody: null,
        currentVersion: Math.max(expectedVersion, active.baseVersion),
      }
      active.error = MESSAGE_DELETED_WHILE_EDITING
    } else if (result.kind === 'http' && result.status === 409 && result.error === 'version_conflict') {
      const latest = resolveCurrentMessage(channelId, messageId)
      if (latest?.deleted) {
        active.conflict = { kind: 'deleted', currentBody: null, currentVersion: latest.version }
        active.error = MESSAGE_DELETED_WHILE_EDITING
      } else {
        const currentVersion = latest && latest.version > expectedVersion
          ? latest.version
          : (active.conflict?.currentVersion ?? expectedVersion)
        const currentBody = latest && latest.version > expectedVersion
          ? (latest.body ?? '')
          : (active.conflict?.currentBody ?? null)
        active.conflict = { kind: 'updated', currentBody, currentVersion }
        active.error = editErrorMessage(result)
      }
    } else {
      active.error = editErrorMessage(result)
    }

    notify()
    return false
  }

  function close(): void {
    closed = true
    requestSeq++
    unsubscribeSync()
    active = null
    pendingSwitch = null
    listeners.clear()
  }

  return {
    writesEnabled,
    get: snapshot,
    getPendingSwitch: () => pendingSwitch,
    start,
    confirmSwitch,
    cancelSwitch,
    setDraft,
    save,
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

export type MessageEditController = ReturnType<typeof createMessageEdit>
