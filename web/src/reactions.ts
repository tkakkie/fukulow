import type { Message, ReactionEmoji, ReactionRequest, ReactionResponse, Result } from './api'
import {
  REACTION_LIMIT_MESSAGE,
  REACTION_RETRY_EXPIRED_MESSAGE,
  reactionWriteErrorMessage,
} from './reaction-errors'
import { reactionWritesEnabled as defaultWritesEnabled } from './reaction-writes'
import type { SyncView } from './protocol-types'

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
  get(): Pick<SyncView, 'historyGeneration' | 'channels'>
  historyIssue(): number | undefined
  observeHistoryGeneration(generation?: string): unknown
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
  confirmedPresent: boolean
  desiredPresent: boolean
  pendingOverlay: boolean
  inFlight: boolean
  settleTimer: ReturnType<typeof setTimeout> | null
  retryTimer: ReturnType<typeof setTimeout> | null
  pendingOperation: PendingOperation | null
}

const slotKey = (channelId: string, messageId: string, emoji: ReactionEmoji) => `${channelId}\0${messageId}\0${emoji}`
const messageKey = (channelId: string, messageId: string) => `${channelId}\0${messageId}`

export function createReactions(sync: ReactionSync, options: ReactionsOptions) {
  const writesEnabled = options.writesEnabled ?? defaultWritesEnabled
  const settleMs = options.settleMs ?? REACTION_SETTLE_MS
  const maxOperationAgeMs = options.maxOperationAgeMs ?? REACTION_OPERATION_TTL_MS
  const now = options.now ?? (() => Date.now())
  const newId = options.newId ?? (() => crypto.randomUUID())

  const slots = new Map<string, ReactionSlot>()
  const errors = new Map<string, string>()
  const listeners = new Set<() => void>()
  let revision = 0
  let closed = false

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
      const prefix = `${channelId}\0${message.id}\0`
      for (const [key, slot] of slots) {
        if (!key.startsWith(prefix) || !slot.pendingOverlay) continue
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

    if (!isRetry && slot.desiredPresent === slot.confirmedPresent) {
      deleteSlot(key)
      notify()
      return
    }

    const currentTime = now()
    if (isRetry) {
      if (!slot.pendingOperation || currentTime - slot.pendingOperation.firstAttemptAt >= maxOperationAgeMs) {
        slot.pendingOperation = null
        deleteSlot(key)
        errors.set(messageKey(slot.channelId, slot.messageId), REACTION_RETRY_EXPIRED_MESSAGE)
        notify()
        return
      }
    } else if (
      !slot.pendingOperation ||
      slot.pendingOperation.present !== slot.desiredPresent ||
      currentTime - slot.pendingOperation.firstAttemptAt >= maxOperationAgeMs
    ) {
      slot.pendingOperation = {
        id: newId(),
        present: slot.desiredPresent,
        firstAttemptAt: currentTime,
      }
    }

    const op = slot.pendingOperation
    const syncState = sync.get()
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

    if (closed || slots.get(key) !== slot) return
    slot.inFlight = false

    if (result.ok) {
      slot.confirmedPresent = result.data.my_reactions.includes(slot.emoji)
      slot.pendingOperation = null
      errors.delete(messageKey(slot.channelId, slot.messageId))
      sync.observeHistoryGeneration(result.data.history_generation)
      if (issue !== undefined && subscription !== undefined) {
        await sync.applyReactionAck(slot.channelId, result.data, issue, subscription)
      }
      if (closed || slots.get(key) !== slot) return
      if (slot.desiredPresent !== slot.confirmedPresent) {
        slot.settleTimer = setTimeout(() => { void flushSlot(key) }, settleMs)
      } else {
        deleteSlot(key)
      }
      notify()
      return
    }

    options.onAccess?.(result)

    const isRetryableBackoff =
      (result.kind === 'http' && result.status === 429) ||
      (result.kind === 'network' && result.error !== 'reaction_writes_disabled' && result.retryAfterMs !== undefined)

    if (isRetryableBackoff) {
      const mKey = messageKey(slot.channelId, slot.messageId)
      if (now() - op.firstAttemptAt >= maxOperationAgeMs) {
        slot.pendingOperation = null
        deleteSlot(key)
        errors.set(mKey, REACTION_RETRY_EXPIRED_MESSAGE)
        notify()
        return
      }
      errors.set(mKey, reactionWriteErrorMessage(result))
      if (slot.desiredPresent !== op.present) {
        slot.pendingOperation = null
        if (slot.desiredPresent === slot.confirmedPresent) {
          deleteSlot(key)
        } else {
          slot.settleTimer = setTimeout(() => { void flushSlot(key) }, settleMs)
        }
      } else {
        const delayMs = Math.max(0, result.retryAfterMs ?? 1000)
        slot.retryTimer = setTimeout(() => { void flushSlot(key, true) }, delayMs)
      }
      notify()
      return
    }

    if (result.kind === 'http' && result.status === 409 && result.error === 'history_generation_changed') {
      sync.observeHistoryGeneration()
    }
    deleteSlot(key)
    errors.set(messageKey(slot.channelId, slot.messageId), reactionWriteErrorMessage(result))
    notify()
  }

  function toggle(
    channelId: string,
    message: Pick<Message, 'id' | 'deleted' | 'reactions' | 'my_reactions'>,
    emoji: ReactionEmoji,
  ): void {
    if (!writesEnabled || closed || message.deleted) return
    const currentChips = displayReactions(channelId, message)
    const existingChip = currentChips.find(c => c.emoji === emoji)
    const desiredPresent = !(existingChip?.reactedByMe ?? false)
    const confirmedPresent = (message.my_reactions ?? []).includes(emoji)
    const mKey = messageKey(channelId, message.id)

    if (desiredPresent && !existingChip && currentChips.length >= MAX_DISTINCT_REACTIONS) {
      errors.set(mKey, REACTION_LIMIT_MESSAGE)
      notify()
      return
    }

    errors.delete(mKey)
    const key = slotKey(channelId, message.id, emoji)
    const existingSlot = slots.get(key)
    if (existingSlot) {
      clearTimers(existingSlot)
      existingSlot.confirmedPresent = confirmedPresent
      existingSlot.desiredPresent = desiredPresent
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
        existingSlot.settleTimer = setTimeout(() => { void flushSlot(key) }, settleMs)
      }
      notify()
      return
    }

    if (desiredPresent === confirmedPresent) return

    const slot: ReactionSlot = {
      channelId,
      messageId: message.id,
      emoji,
      confirmedPresent,
      desiredPresent,
      pendingOverlay: true,
      inFlight: false,
      settleTimer: null,
      retryTimer: null,
      pendingOperation: null,
    }
    slots.set(key, slot)
    slot.settleTimer = setTimeout(() => { void flushSlot(key) }, settleMs)
    notify()
  }

  function clearError(channelId: string, messageId: string) {
    if (errors.delete(messageKey(channelId, messageId))) notify()
  }

  function close() {
    closed = true
    for (const slot of slots.values()) clearTimers(slot)
    slots.clear()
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
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    close,
  }
}

export type ReactionsController = ReturnType<typeof createReactions>
