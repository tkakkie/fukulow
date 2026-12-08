import type {
  EditMessageRequest,
  Message,
  MessageMutationResponse,
  Result,
} from './api'
import { messageBodyError } from './message-rules'
import {
  CHANNEL_ARCHIVED_EDIT_ERROR,
  editErrorMessage,
  MESSAGE_CONFLICT_FETCH_FAILED,
  MESSAGE_DELETED_WHILE_EDITING,
  MESSAGE_HISTORY_RESET_WHILE_EDITING,
  MESSAGE_UPDATED_WHILE_EDITING,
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

export type { FetchCurrentMessageApi, MessageMutationSync }

export type MessageEditApi = (
  channelId: string,
  messageId: string,
  body: EditMessageRequest,
) => Promise<Result<MessageMutationResponse>>

export type EditOrigin = 'timeline' | 'topic' | 'reply'

export type MessageEditTarget = Pick<Message, 'id' | 'version' | 'body' | 'deleted'> & {
  created_seq?: number
  topic_id?: string | null
  reply_root_id?: string | null
}

export type EditConflictState = {
  kind: 'updated' | 'deleted'
  currentBody: string | null
  currentVersion: number
}

export type MessageEditState = {
  channelId: string
  messageId: string
  origin: EditOrigin
  originScopeId: string | null
  baseVersion: number
  baseBody: string
  draft: string
  busy: boolean
  error: string | null
  conflict: EditConflictState | null
  conflictUnresolved: boolean
  generationReset: boolean
  archived: boolean
  archiveStatePending: boolean
}

export type PendingEditSwitch = {
  channelId: string
  message: Pick<MessageEditTarget, 'id'>
  origin: EditOrigin
  originScopeId: string | null
  historyEpoch: number
  historyIssue: number | undefined
  observedVersion: number
}

export type MessageEditOptions = {
  api: MessageEditApi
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
  ) => MessageEditTarget | undefined
  onAccess?: (result: Result<unknown>) => void
}

type ActiveEdit = MessageEditState & {
  createdSeq: number
  operationId: string | null
  operationBody: string | null
  operationExpectedVersion: number | null
  historyEpoch: number
}

export type StartEditOutcome = 'started' | 'active' | 'confirm' | 'busy' | 'blocked'

export function createMessageEdit(sync: MessageMutationSync, options: MessageEditOptions) {
  const writesEnabled = options.writesEnabled ?? defaultWritesEnabled
  const requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_MUTATION_TIMEOUT_MS
  const newId = options.newId ?? (() => crypto.randomUUID())
  const getLifetime = options.accessLifetime ?? (() => (closed ? 'retired_organization' : 'current'))
  const deadlines = createRequestDeadlines()

  let active: ActiveEdit | null = null
  let pendingSwitch: PendingEditSwitch | null = null
  let selectedChannelId: string | null | undefined = undefined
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
      origin: active.origin,
      originScopeId: active.originScopeId,
      baseVersion: active.baseVersion,
      baseBody: active.baseBody,
      draft: active.draft,
      busy: active.busy,
      error: active.error,
      conflict: active.conflict ? { ...active.conflict } : null,
      conflictUnresolved: active.conflictUnresolved,
      generationReset: active.generationReset,
      archived: active.archived,
      archiveStatePending: active.archiveStatePending,
    }
  }

  function resolveCurrentMessage(channelId: string, messageId: string) {
    const fromSync = sync.get().channels[channelId]?.messages.find(m => m.id === messageId)
    if (fromSync) return fromSync
    return options.resolveMessage?.(channelId, messageId)
  }

  function isDirty(edit: ActiveEdit): boolean {
    if (edit.conflict?.kind === 'deleted') return edit.draft.length > 0
    if (edit.generationReset) return edit.draft.length > 0
    const reference = edit.conflict?.kind === 'updated' && edit.conflict.currentBody !== null
      ? edit.conflict.currentBody
      : edit.baseBody
    return edit.draft !== reference
  }

  function clearOperation(edit: ActiveEdit): void {
    edit.operationId = null
    edit.operationBody = null
    edit.operationExpectedVersion = null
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

  function markDeleted(edit: ActiveEdit, version: number): boolean {
    if (edit.conflict?.kind === 'deleted' && edit.conflict.currentVersion >= version) return false
    clearOperation(edit)
    // If the user never changed the text, discard cleanly so no deleted body remains visible.
    if (edit.draft === edit.baseBody) {
      requestSeq++
      deadlines.cancel()
      active = null
      pendingSwitch = null
      return true
    }
    edit.baseBody = ''
    edit.conflict = { kind: 'deleted', currentBody: null, currentVersion: version }
    edit.conflictUnresolved = false
    edit.error = MESSAGE_DELETED_WHILE_EDITING
    return true
  }

  function applyLiveMessageUpdate(current: MessageEditTarget): boolean {
    if (!active || active.messageId !== current.id || active.generationReset) return false
    const observedVersion = active.conflict
      ? Math.max(active.baseVersion, active.conflict.currentVersion)
      : active.baseVersion
    if (current.deleted) {
      return markDeleted(active, current.version)
    }
    if (active.conflict?.kind === 'deleted') return false
    if (current.version > observedVersion) {
      active.conflict = { kind: 'updated', currentBody: current.body ?? '', currentVersion: current.version }
      active.conflictUnresolved = false
      if (active.error === MESSAGE_CONFLICT_FETCH_FAILED) {
        active.error = MESSAGE_UPDATED_WHILE_EDITING
      }
      if (active.operationExpectedVersion !== current.version) {
        clearOperation(active)
      }
      return true
    }
    return false
  }

  function observeSwitchMessage(channelId: string, message: MessageEditTarget): boolean {
    if (pendingSwitch?.channelId !== channelId || pendingSwitch.message.id !== message.id) return false
    if (message.deleted) {
      pendingSwitch = null
      return true
    }
    pendingSwitch.observedVersion = Math.max(pendingSwitch.observedVersion, message.version)
    return false
  }

  function reconcileState(records?: ReadonlyMap<string, Message[]>): void {
    if (closed || !active) return
    const archiveStatePending = options.isChannelArchivePending?.(active.channelId) ?? false
    let changed = archiveStatePending !== active.archiveStatePending
    active.archiveStatePending = archiveStatePending
    if (pendingSwitch !== null) {
      const { channelId, message, historyEpoch, historyIssue } = pendingSwitch
      const pendingCurrent = resolveCurrentMessage(channelId, message.id)
      if (
        historyEpoch !== sync.get().historyEpoch || historyIssue !== sync.historyIssue() ||
        getLifetime() !== 'current' || isMutationTargetDeleted(sync, channelId, message.id, pendingCurrent)
      ) {
        pendingSwitch = null
        changed = true
      } else {
        const observed = records?.get(channelId)?.find(record => record.id === message.id)
        if (observed && observeSwitchMessage(channelId, observed)) changed = true
        if (pendingCurrent && observeSwitchMessage(channelId, pendingCurrent)) changed = true
      }
    }
    const invalid = checkActiveValidity()
    if (invalid !== null) {
      if (active.busy) {
        requestSeq++
        deadlines.cancel()
        active.busy = false
        changed = true
      }
      if (invalid === 'history_reset') {
        clearOperation(active)
        if (!isDirty(active)) {
          requestSeq++
          deadlines.cancel()
          active = null
          pendingSwitch = null
          notify()
          return
        }
        if (!active.generationReset) {
          active.generationReset = true
          active.error = MESSAGE_HISTORY_RESET_WHILE_EDITING
          changed = true
        }
        if (changed) notify()
        return
      }
      if (invalid === 'channel_archived') {
        clearOperation(active)
        if (!isDirty(active)) {
          requestSeq++
          deadlines.cancel()
          active = null
          pendingSwitch = null
          notify()
          return
        }
        if (!active.archived) {
          active.archived = true
          active.error = CHANNEL_ARCHIVED_EDIT_ERROR
          changed = true
        }
        const current = resolveCurrentMessage(active.channelId, active.messageId)
        if (isMutationTargetDeleted(sync, active.channelId, active.messageId, current)) {
          const version = Math.max(active.baseVersion, active.conflict?.currentVersion ?? 0, current?.version ?? 0)
          if (markDeleted(active, version)) changed = true
        }
        if (changed) notify()
        return
      }
      if (invalid !== 'channel_changed') {
        clearOperation(active)
        if (!isDirty(active)) {
          requestSeq++
          deadlines.cancel()
          active = null
          pendingSwitch = null
          notify()
          return
        }
      }
      if (changed) notify()
      return
    }

    if (active.archived) {
      active.archived = false
      if (active.error === CHANNEL_ARCHIVED_EDIT_ERROR) active.error = null
      changed = true
    }
    const current = resolveCurrentMessage(active.channelId, active.messageId)
    if (isMutationTargetDeleted(sync, active.channelId, active.messageId, current)) {
      const version = Math.max(active.baseVersion, active.conflict?.currentVersion ?? 0, current?.version ?? 0)
      if (markDeleted(active, version)) changed = true
    } else if (current && applyLiveMessageUpdate(current)) {
      changed = true
    }
    if (changed) notify()
  }

  const unsubscribeSync = sync.subscribe((_changed, records) => reconcileState(records))
  const unsubscribeChannels = options.subscribeChannels?.(() => reconcileState())

  function openNew(
    channelId: string,
    message: MessageEditTarget,
    origin: EditOrigin,
    originScopeId: string | null,
  ) {
    requestSeq++
    deadlines.cancel()
    pendingSwitch = null
    active = {
      channelId,
      messageId: message.id,
      origin,
      originScopeId,
      createdSeq: message.created_seq ?? 0,
      baseVersion: message.version,
      baseBody: message.body ?? '',
      draft: message.body ?? '',
      busy: false,
      error: null,
      conflict: null,
      conflictUnresolved: false,
      generationReset: false,
      archived: false,
      archiveStatePending: options.isChannelArchivePending?.(channelId) ?? false,
      operationId: null,
      operationBody: null,
      operationExpectedVersion: null,
      historyEpoch: sync.get().historyEpoch,
    }
    notify()
  }

  function start(
    channelId: string,
    message: MessageEditTarget,
    origin: EditOrigin = 'timeline',
    originScopeId?: string | null,
  ): StartEditOutcome {
    if (!writesEnabled || closed || message.deleted) return 'blocked'
    if (options.isChannelArchived?.(channelId) || options.isChannelRevoked?.(channelId)) return 'blocked'
    const resolvedScopeId =
      originScopeId !== undefined
        ? originScopeId
        : origin === 'topic'
          ? (message.topic_id ?? null)
          : origin === 'reply'
            ? (message.reply_root_id ?? message.id)
            : null
    if (active && active.channelId === channelId && active.messageId === message.id) {
      if (active.origin !== origin || active.originScopeId !== resolvedScopeId) {
        active.origin = origin
        active.originScopeId = resolvedScopeId
        notify()
      }
      return 'active'
    }
    if (active) {
      if (active.busy) return 'busy'
      if (isDirty(active)) {
        const current = resolveCurrentMessage(channelId, message.id)
        pendingSwitch = {
          channelId, message: { id: message.id }, origin, originScopeId: resolvedScopeId,
          historyEpoch: sync.get().historyEpoch, historyIssue: sync.historyIssue(),
          observedVersion: Math.max(message.version, current?.version ?? 0),
        }
        notify()
        return 'confirm'
      }
    }
    openNew(channelId, message, origin, resolvedScopeId)
    return 'started'
  }

  function confirmSwitch(): boolean {
    if (!writesEnabled || closed || !pendingSwitch || active?.busy) return false
    const next = pendingSwitch
    const { channelId, message, historyEpoch } = next
    const current = resolveCurrentMessage(channelId, message.id)
    if (
      !current || current.version < next.observedVersion || next.historyIssue !== sync.historyIssue() ||
      isMutationTargetDeleted(sync, channelId, message.id, current) ||
      options.isChannelArchivePending?.(channelId) ||
      checkMutationValidity({
        closed, lifetime: getLifetime(), syncState: sync.get(), channelId, historyEpoch, selectedChannelId,
        isChannelArchived: options.isChannelArchived, isChannelRevoked: options.isChannelRevoked,
      }) !== null
    ) {
      pendingSwitch = null
      notify()
      return false
    }
    openNew(channelId, current, next.origin, next.originScopeId)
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
    if (active.conflict?.kind !== 'deleted' && !active.generationReset && !active.archived) {
      active.error = null
    }
    if (text !== active.operationBody) {
      clearOperation(active)
    }
    notify()
  }

  function cancel(): boolean {
    if (!active) return false
    requestSeq++
    deadlines.cancel()
    active = null
    pendingSwitch = null
    notify()
    return true
  }

  function observeMessage(channelId: string, message: MessageEditTarget): void {
    let changed = observeSwitchMessage(channelId, message)
    if (active && active.channelId === channelId && active.messageId === message.id && applyLiveMessageUpdate(message)) {
      changed = true
    }
    if (changed) notify()
  }

  function onNavigate(channelId: string | undefined): void {
    selectedChannelId = channelId ?? null
    if (!active) return
    if (active.channelId !== channelId) {
      let changed = false
      if (active.busy) {
        requestSeq++
        deadlines.cancel()
        active.busy = false
        changed = true
      }
      if (!isDirty(active)) {
        requestSeq++
        deadlines.cancel()
        active = null
        pendingSwitch = null
        notify()
        return
      }
      if (changed) notify()
    }
  }

  async function save(): Promise<boolean> {
    if (!writesEnabled || closed || !active || active.busy) return false
    if (options.isChannelArchivePending?.(active.channelId)) return false
    if (active.conflict?.kind === 'deleted' || active.generationReset || active.conflictUnresolved) return false
    if (active.conflict?.kind === 'updated' && active.conflict.currentBody === null) return false

    const preInvalid = checkActiveValidity()
    if (preInvalid !== null) {
      if (preInvalid === 'channel_archived') {
        active.archived = true
        active.error = CHANNEL_ARCHIVED_EDIT_ERROR
        notify()
      } else if (preInvalid === 'history_reset') {
        active.generationReset = true
        active.error = MESSAGE_HISTORY_RESET_WHILE_EDITING
        pendingSwitch = null
        notify()
      }
      return false
    }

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
    const createdSeq = active.createdSeq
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
      return false
    }

    if (decision === 'reset') {
      active.busy = false
      clearOperation(active)
      active.generationReset = true
      active.error = MESSAGE_HISTORY_RESET_WHILE_EDITING
      pendingSwitch = null
      notify()
      return false
    }

    if (isStaleMutationResponse(decision, sync, issue, startEpoch)) {
      active.busy = false
      notify()
      return false
    }

    const postInvalid = checkActiveValidity()
    if (result.ok) {
      await sync.settleHistory(channelId, [result.data.message])
      if (closed || token !== requestSeq) return true
      active = null
      pendingSwitch = null
      notify()
      return true
    }

    if (postInvalid !== null) {
      active.busy = false
      if (postInvalid === 'channel_archived') {
        active.archived = true
        active.error = CHANNEL_ARCHIVED_EDIT_ERROR
      } else if (postInvalid === 'history_reset') {
        active.generationReset = true
        active.error = MESSAGE_HISTORY_RESET_WHILE_EDITING
        pendingSwitch = null
      }
      notify()
      return false
    }

    const isRetryable =
      (result.kind === 'network' && result.error !== 'message_writes_disabled') ||
      (result.kind === 'http' && (result.status === 429 || result.status >= 500 || result.status === 408))
    if (!isRetryable) {
      clearOperation(active)
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'message_deleted') {
      active.busy = false
      markDeleted(active, Math.max(expectedVersion, active.baseVersion))
      notify()
      return false
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'version_conflict') {
      const latest = resolveCurrentMessage(channelId, messageId)
      if (isMutationTargetDeleted(sync, channelId, messageId, latest)) {
        active.busy = false
        const version = Math.max(expectedVersion, active.baseVersion, active.conflict?.currentVersion ?? 0, latest?.version ?? 0)
        markDeleted(active, version)
        notify()
        return false
      }
      if (latest && latest.version > expectedVersion) {
        active.busy = false
        active.conflict = { kind: 'updated', currentBody: latest.body ?? '', currentVersion: latest.version }
        active.conflictUnresolved = false
        active.error = editErrorMessage(result)
        notify()
        return false
      }
      active.conflict = { kind: 'updated', currentBody: null, currentVersion: expectedVersion }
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
          return false
        }
        active.busy = false
        if (checkActiveValidity() !== null) {
          notify()
          return false
        }
        if (active.conflict?.kind !== 'deleted') {
          const latest = resolveCurrentMessage(channelId, messageId)
          if (isMutationTargetDeleted(sync, channelId, messageId, latest)) {
            const version = Math.max(
              active.baseVersion,
              active.conflict?.currentVersion ?? 0,
              latest?.version ?? 0,
              fetched.ok ? fetched.data.version : 0,
            )
            markDeleted(active, version)
          } else {
            const observedVersion = active.conflict
              ? Math.max(active.baseVersion, active.conflict.currentVersion)
              : active.baseVersion
            if (fetched.ok) {
              if (fetched.data.deleted) {
                markDeleted(active, fetched.data.version)
              } else if (fetched.data.version > observedVersion) {
                active.conflict = {
                  kind: 'updated',
                  currentBody: fetched.data.body ?? '',
                  currentVersion: fetched.data.version,
                }
                active.conflictUnresolved = false
                active.error = editErrorMessage(result)
                if (active.operationExpectedVersion !== fetched.data.version) {
                  clearOperation(active)
                }
              } else if (active.conflictUnresolved) {
                active.error = MESSAGE_CONFLICT_FETCH_FAILED
              }
            } else if (active.conflictUnresolved) {
              active.error = MESSAGE_CONFLICT_FETCH_FAILED
            }
          }
        }
        notify()
        return false
      }
      active.busy = false
      active.error = editErrorMessage(result)
      notify()
      return false
    }

    active.busy = false
    active.error = editErrorMessage(result)
    notify()
    return false
  }

  function close(): void {
    closed = true
    requestSeq++
    deadlines.cancel()
    unsubscribeSync()
    unsubscribeChannels?.()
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
