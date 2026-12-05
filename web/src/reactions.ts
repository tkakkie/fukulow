import {
  historyObservation,
  type Message,
  type ReactionEmoji,
  type ReactionRequest,
  type ReactionResponse,
  type Result,
} from './api'
import type { AccessLifetime, HistoryObservation, HistoryObservationResult, SyncView } from './protocol-types'
import {
  REACTION_LIMIT_MESSAGE,
  REACTION_RETRY_EXPIRED_MESSAGE,
  reactionWriteErrorMessage,
} from './reaction-errors'
import { reactionWritesEnabled as defaultWritesEnabled } from './reaction-writes'

export const MAX_DISTINCT_REACTIONS = 20
export const REACTION_SETTLE_MS = 300
export const REACTION_OPERATION_TTL_MS = 24 * 60 * 60 * 1000

export type DisplayReaction = Readonly<{
  emoji: ReactionEmoji
  count: number
  reactedByMe: boolean
  pending: boolean
}>

export type ReactionWriteApi = (
  channelId: string,
  messageId: string,
  body: ReactionRequest,
) => Promise<Result<ReactionResponse>>

export type ReactionSync = {
  get(): Pick<SyncView, 'historyGeneration' | 'historyEpoch' | 'channels'>
  historyIssue(): number | undefined
  observeHistoryResult(result: HistoryObservation, issue: number | undefined, lifetime: AccessLifetime): HistoryObservationResult | undefined
  applyReactionAck(channel: string, response: ReactionResponse, issue: number, subscription: number): Promise<unknown>
}

export type ReactionsOptions = {
  api: ReactionWriteApi
  selfId: () => string
  writesEnabled?: boolean
  settleMs?: number
  maxOperationAgeMs?: number
  now?: () => number
  newId?: () => string
  accessLifetime?: () => AccessLifetime
  resolveMessage?: (
    channelId: string,
    messageId: string,
  ) => Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'> | undefined
  onAccess?: (result: Result<unknown>) => void
}

type PendingOperation = {
  id: string
  present: boolean
  firstAttemptAt: number
}

type ReactionSlot = {
  channelId: string
  messageId: string
  emoji: ReactionEmoji
  desiredPresent: boolean
  intentVersion: number
  historyEpoch: number
  pendingOverlay: boolean
  inFlight: boolean
  settleTimer: ReturnType<typeof setTimeout> | null
  retryTimer: ReturnType<typeof setTimeout> | null
  pendingOperation: PendingOperation | null
  // The ambiguous operation this slot may retry, taken when the slot is tapped, so its 24 h check does not depend on
  // whether another key's flush has pruned the shared map in between.
  retryOperation: SavedOperation | null
}

type SavedOperation = { op: PendingOperation; historyEpoch: number }

const slotKey = (channelId: string, messageId: string, emoji: ReactionEmoji) => `${channelId}\0${messageId}\0${emoji}`
const messageKey = (channelId: string, messageId: string) => `${channelId}\0${messageId}`

export function createReactions(sync: ReactionSync, options: ReactionsOptions) {
  const writesEnabled = options.writesEnabled ?? defaultWritesEnabled
  const settleMs = options.settleMs ?? REACTION_SETTLE_MS
  const maxOperationAgeMs = options.maxOperationAgeMs ?? REACTION_OPERATION_TTL_MS
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => crypto.randomUUID())
  const getLifetime = options.accessLifetime ?? (() => (closed ? 'retired_organization' : 'current'))

  const slots = new Map<string, ReactionSlot>()
  const ambiguousOps = new Map<string, SavedOperation>()
  const backoffDeadlines = new Map<string, number>()
  const errors = new Map<string, string>()
  const listeners = new Set<() => void>()
  let revision = 0
  let closed = false

  // Bounds the maps to the last 24 h of activity: R3 drops operation_ids after that, and passed backoffs mean nothing.
  function pruneExpired(currentTime: number) {
    for (const [key, saved] of ambiguousOps) {
      if (currentTime - saved.op.firstAttemptAt >= maxOperationAgeMs) ambiguousOps.delete(key)
    }
    for (const [key, until] of backoffDeadlines) {
      if (until <= currentTime) backoffDeadlines.delete(key)
    }
  }

  function notify() {
    revision += 1
    for (const listener of [...listeners]) listener()
  }

  function clearTimers(slot: ReactionSlot) {
    if (slot.settleTimer !== null) {
      clearTimeout(slot.settleTimer)
      slot.settleTimer = null
    }
    if (slot.retryTimer !== null) {
      clearTimeout(slot.retryTimer)
      slot.retryTimer = null
    }
  }

  function deleteSlot(key: string) {
    const slot = slots.get(key)
    if (!slot) return
    clearTimers(slot)
    slots.delete(key)
  }

  function currentMessage(
    channelId: string,
    messageId: string,
  ): Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'> | undefined {
    const fromSync = sync.get().channels[channelId]?.messages.find(m => m.id === messageId)
    if (fromSync) return fromSync
    return options.resolveMessage?.(channelId, messageId)
  }

  function currentConfirmed(channelId: string, messageId: string, emoji: ReactionEmoji): boolean | 'deleted' | undefined {
    const msg = currentMessage(channelId, messageId)
    if (!msg) return undefined
    if (msg.deleted) return 'deleted'
    if (msg.my_reactions === undefined) return undefined
    return msg.my_reactions.includes(emoji)
  }

  function scheduleFlush(key: string, slot: ReactionSlot, isRetry: boolean): boolean {
    const currentTime = now()
    const backoffUntil = backoffDeadlines.get(key) ?? 0
    if (backoffUntil <= currentTime) backoffDeadlines.delete(key)
    const targetAt = isRetry ? Math.max(currentTime, backoffUntil) : Math.max(currentTime + settleMs, backoffUntil)

    if (isRetry) {
      const op = slot.pendingOperation
      if (!op || currentTime >= op.firstAttemptAt + maxOperationAgeMs || targetAt >= op.firstAttemptAt + maxOperationAgeMs) {
        return false
      }
    }

    const delayMs = Math.max(0, targetAt - currentTime)
    if (isRetry) {
      slot.retryTimer = setTimeout(() => { void flushSlot(key, true) }, delayMs)
    } else {
      slot.settleTimer = setTimeout(() => { void flushSlot(key, false) }, delayMs)
    }
    return true
  }

  function resetHistory(): void {
    let changed = false
    for (const slot of slots.values()) {
      clearTimers(slot)
      changed = true
    }
    slots.clear()
    ambiguousOps.clear()
    backoffDeadlines.clear()
    if (errors.size > 0) {
      errors.clear()
      changed = true
    }
    if (changed) notify()
  }

  function displayReactions(channelId: string, message: Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'>): DisplayReaction[] {
    if (message.deleted) return []
    const confirmedMy = new Set<ReactionEmoji>(message.my_reactions ?? [])
    const byEmoji = new Map<ReactionEmoji, { count: number; reactedByMe: boolean; pending: boolean }>()
    for (const entry of message.reactions ?? []) {
      if (entry.count > 0) {
        byEmoji.set(entry.emoji, {
          count: entry.count,
          reactedByMe: confirmedMy.has(entry.emoji),
          pending: false,
        })
      }
    }
    if (writesEnabled) {
      const currentEpoch = sync.get().historyEpoch
      const prefix = `${channelId}\0${message.id}\0`
      for (const [key, slot] of slots) {
        if (!key.startsWith(prefix) || !slot.pendingOverlay || slot.historyEpoch !== currentEpoch) continue
        const existing = byEmoji.get(slot.emoji)
        const wasConfirmed = confirmedMy.has(slot.emoji)
        if (slot.desiredPresent) {
          if (existing) {
            const count = wasConfirmed ? existing.count : existing.count + 1
            byEmoji.set(slot.emoji, { count, reactedByMe: true, pending: true })
          } else {
            byEmoji.set(slot.emoji, { count: 1, reactedByMe: true, pending: true })
          }
        } else if (existing) {
          const count = wasConfirmed ? existing.count - 1 : existing.count
          if (count > 0) byEmoji.set(slot.emoji, { count, reactedByMe: false, pending: true })
          else byEmoji.delete(slot.emoji)
        }
      }
    }
    return [...byEmoji.entries()].map(([emoji, info]) => ({ emoji, ...info }))
  }

  async function flushSlot(key: string, isRetry = false): Promise<void> {
    if (closed || !writesEnabled) return
    const slot = slots.get(key)
    if (!slot || slot.inFlight) return
    clearTimers(slot)

    const syncState = sync.get()
    if (slot.historyEpoch !== syncState.historyEpoch) {
      deleteSlot(key)
      notify()
      return
    }

    const confirmedBefore = currentConfirmed(slot.channelId, slot.messageId, slot.emoji)
    if (confirmedBefore === 'deleted') {
      ambiguousOps.delete(key)
      deleteSlot(key)
      notify()
      return
    }
    if (confirmedBefore !== undefined && slot.desiredPresent === confirmedBefore) {
      deleteSlot(key)
      notify()
      return
    }

    const currentTime = now()
    const saved = slot.retryOperation ?? ambiguousOps.get(key)
    pruneExpired(currentTime)
    if (saved && saved.historyEpoch !== syncState.historyEpoch) {
      ambiguousOps.delete(key)
    }
    const matchingSaved =
      saved && saved.historyEpoch === syncState.historyEpoch && saved.op.present === slot.desiredPresent
        ? saved.op
        : null
    const existingOp =
      slot.pendingOperation && slot.pendingOperation.present === slot.desiredPresent
        ? slot.pendingOperation
        : matchingSaved

    if (existingOp && currentTime - existingOp.firstAttemptAt >= maxOperationAgeMs) {
      // R3: past 24 h the old operation_id is dropped; this straddling retap is not sent, a later tap is a new intent.
      ambiguousOps.delete(key)
      deleteSlot(key)
      errors.set(messageKey(slot.channelId, slot.messageId), REACTION_RETRY_EXPIRED_MESSAGE)
      notify()
      return
    }

    if (isRetry) {
      if (!existingOp) {
        deleteSlot(key)
        errors.set(messageKey(slot.channelId, slot.messageId), REACTION_RETRY_EXPIRED_MESSAGE)
        notify()
        return
      }
      slot.pendingOperation = existingOp
    } else if (existingOp) {
      slot.pendingOperation = existingOp
    } else {
      slot.pendingOperation = {
        id: newId(),
        present: slot.desiredPresent,
        firstAttemptAt: currentTime,
      }
    }

    const op = slot.pendingOperation
    const dispatchedIntent = slot.intentVersion
    const issue = sync.historyIssue()
    const subscription = syncState.channels[slot.channelId]?.subscription?.id
    const body: ReactionRequest = {
      operation_id: op.id,
      member_id: options.selfId(),
      emoji: slot.emoji,
      present: op.present,
      ...(syncState.historyGeneration ? { history_generation: syncState.historyGeneration } : {}),
    }

    slot.inFlight = true
    notify()

    let result: Result<ReactionResponse>
    try {
      result = await options.api(slot.channelId, slot.messageId, body)
    } catch {
      result = { ok: false, kind: 'network' }
    }

    if (!result.ok) options.onAccess?.(result)
    const lifetime = getLifetime()
    const decision = sync.observeHistoryResult(historyObservation(result), issue, lifetime)

    if (closed || lifetime !== 'current') {
      if (slots.get(key) === slot) deleteSlot(key)
      return
    }

    if (decision === 'reset') {
      resetHistory()
      if (!result.ok && result.kind === 'http' && result.status === 409 && result.error === 'history_generation_changed') {
        errors.set(messageKey(slot.channelId, slot.messageId), reactionWriteErrorMessage(result))
        notify()
      }
      return
    }

    if (decision === 'stale' || decision === 'ignored') {
      if (slots.get(key) === slot) {
        deleteSlot(key)
        notify()
      }
      return
    }

    if (slots.get(key) !== slot || slot.historyEpoch !== sync.get().historyEpoch) {
      if (slots.get(key) === slot) {
        deleteSlot(key)
        notify()
      }
      return
    }
    slot.inFlight = false

    if (result.ok) {
      slot.pendingOperation = null
      slot.retryOperation = null
      ambiguousOps.delete(key)
      backoffDeadlines.delete(key)
      errors.delete(messageKey(slot.channelId, slot.messageId))
      if (issue !== undefined && subscription !== undefined) {
        await sync.applyReactionAck(slot.channelId, result.data, issue, subscription)
      }
      if (closed || slots.get(key) !== slot || slot.historyEpoch !== sync.get().historyEpoch) return

      if (slot.intentVersion > dispatchedIntent) {
        const confirmedAfter =
          currentConfirmed(slot.channelId, slot.messageId, slot.emoji) ??
          (result.data.deleted ? 'deleted' : result.data.my_reactions.includes(slot.emoji))
        if (confirmedAfter === 'deleted' || slot.desiredPresent === confirmedAfter) {
          deleteSlot(key)
        } else {
          scheduleFlush(key, slot, false)
        }
      } else {
        deleteSlot(key)
      }
      notify()
      return
    }

    const mKey = messageKey(slot.channelId, slot.messageId)
    const isRetryableBackoff =
      (result.kind === 'http' && result.status === 429) ||
      (result.kind === 'http' && result.status === 503 && result.retryAfterMs !== undefined) ||
      (result.kind === 'network' && result.error !== 'reaction_writes_disabled' && result.retryAfterMs !== undefined)

    if (isRetryableBackoff) {
      const delayMs = Math.max(0, result.retryAfterMs ?? 1000)
      const deadline = now() + delayMs
      backoffDeadlines.set(key, Math.max(backoffDeadlines.get(key) ?? 0, deadline))
      slot.retryOperation = { op, historyEpoch: slot.historyEpoch }
      ambiguousOps.set(key, slot.retryOperation)
      errors.set(mKey, reactionWriteErrorMessage(result))

      if (slot.desiredPresent !== op.present) {
        slot.pendingOperation = null
        const confirmedAfter = currentConfirmed(slot.channelId, slot.messageId, slot.emoji)
        if (confirmedAfter === 'deleted' || (confirmedAfter !== undefined && slot.desiredPresent === confirmedAfter)) {
          deleteSlot(key)
        } else {
          scheduleFlush(key, slot, false)
        }
      } else if (!scheduleFlush(key, slot, true)) {
        deleteSlot(key)
        errors.set(mKey, REACTION_RETRY_EXPIRED_MESSAGE)
      }
      notify()
      return
    }

    const isAmbiguous =
      (result.kind === 'network' && result.error !== 'reaction_writes_disabled') ||
      (result.kind === 'http' && (result.status >= 500 || result.status === 408))

    if (isAmbiguous) {
      ambiguousOps.set(key, { op, historyEpoch: slot.historyEpoch })
      deleteSlot(key)
      errors.set(mKey, reactionWriteErrorMessage(result))
      notify()
      return
    }

    ambiguousOps.delete(key)
    backoffDeadlines.delete(key)
    deleteSlot(key)
    errors.set(mKey, reactionWriteErrorMessage(result))
    notify()
  }

  function toggle(
    channelId: string,
    message: Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'>,
    emoji: ReactionEmoji,
  ): void {
    if (!writesEnabled || closed) return
    const liveMessage = currentMessage(channelId, message.id) ?? message
    if (liveMessage.deleted) return
    const currentChips = displayReactions(channelId, liveMessage)
    const existingChip = currentChips.find(c => c.emoji === emoji)
    const desiredPresent = !(existingChip?.reactedByMe ?? false)
    const confirmedPresent = (liveMessage.my_reactions ?? []).includes(emoji)
    const mKey = messageKey(channelId, liveMessage.id)

    if (desiredPresent && !existingChip && currentChips.length >= MAX_DISTINCT_REACTIONS) {
      errors.set(mKey, REACTION_LIMIT_MESSAGE)
      notify()
      return
    }

    errors.delete(mKey)
    const key = slotKey(channelId, liveMessage.id, emoji)
    const currentEpoch = sync.get().historyEpoch
    const existingSlot = slots.get(key)
    if (existingSlot && existingSlot.historyEpoch === currentEpoch) {
      clearTimers(existingSlot)
      existingSlot.desiredPresent = desiredPresent
      existingSlot.intentVersion += 1
      existingSlot.retryOperation ??= ambiguousOps.get(key) ?? null
      if (existingSlot.pendingOperation && existingSlot.pendingOperation.present !== desiredPresent) {
        existingSlot.pendingOperation = null
      }
      if (!existingSlot.inFlight && desiredPresent === confirmedPresent) {
        deleteSlot(key)
        notify()
        return
      }
      existingSlot.pendingOverlay = true
      if (!existingSlot.inFlight) {
        scheduleFlush(key, existingSlot, false)
      }
      notify()
      return
    }
    if (existingSlot) deleteSlot(key)

    if (desiredPresent === confirmedPresent) return

    const slot: ReactionSlot = {
      channelId,
      messageId: liveMessage.id,
      emoji,
      desiredPresent,
      intentVersion: 1,
      historyEpoch: currentEpoch,
      pendingOverlay: true,
      inFlight: false,
      settleTimer: null,
      retryTimer: null,
      pendingOperation: null,
      retryOperation: ambiguousOps.get(key) ?? null,
    }
    slots.set(key, slot)
    scheduleFlush(key, slot, false)
    notify()
  }

  function clearError(channelId: string, messageId: string) {
    if (errors.delete(messageKey(channelId, messageId))) notify()
  }

  function close() {
    closed = true
    for (const slot of slots.values()) clearTimers(slot)
    slots.clear()
    ambiguousOps.clear()
    backoffDeadlines.clear()
    errors.clear()
    listeners.clear()
  }

  return {
    writesEnabled,
    get revision() { return revision },
    displayReactions,
    errorFor: (channelId: string, messageId: string) => errors.get(messageKey(channelId, messageId)) ?? null,
    toggle,
    clearError,
    resetHistory,
    // Retained ambiguous operations and backoffs, for the 24 h memory bound's tests.
    retainedCount: () => ambiguousOps.size + backoffDeadlines.size,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close,
  }
}

export type ReactionsController = ReturnType<typeof createReactions>
