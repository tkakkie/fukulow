import type { Message } from './api'

export const REPLY_NO_LIVE_MESSAGE_REASON = '返信できるメッセージがありません。'

export type ReplyAnchorResolution =
  | { status: 'ready'; targetId: string; recovered: boolean }
  | { status: 'loading'; action: 'none' | 'load_latest' | 'load_older' }
  | { status: 'none_live'; reason: string }
  | { status: 'error' }

export type ReplyAnchorInput = {
  anchorMessageId: string
  anchor: Pick<Message, 'id' | 'deleted'> | null
  messages: readonly Pick<Message, 'id' | 'deleted'>[]
  deletedTargetIds?: ReadonlySet<string>
  isCurrentAnchor: boolean
  loading: boolean
  hasMore: boolean
  hasNewer: boolean
  hasOlder: boolean
  moveInvalidated: boolean
  error: boolean
}

/**
 * Resolves the Reply panel's send target (#287):
 * - Uses the opened anchor while live.
 * - When the anchor is or becomes deleted, recovers to the newest live Message in the chain,
 *   never guessing from a partly loaded tail (`hasMore` / `hasNewer`) or prematurely concluding
 *   none live while `hasOlder` remains unloaded.
 */
export function resolveReplySendTarget(input: ReplyAnchorInput): ReplyAnchorResolution {
  if (!input.isCurrentAnchor || input.moveInvalidated) {
    return { status: 'loading', action: 'none' }
  }

  const deletedIds = input.deletedTargetIds
  const anchorInList = input.messages.find(m => m.id === input.anchorMessageId)
  const matchingAnchor = input.anchor?.id === input.anchorMessageId ? input.anchor : null
  const anchorKnownDeleted =
    Boolean(deletedIds?.has(input.anchorMessageId)) ||
    anchorInList?.deleted === true ||
    matchingAnchor?.deleted === true
  const anchorRecord = anchorInList ?? matchingAnchor

  if (!anchorKnownDeleted && anchorRecord) {
    return { status: 'ready', targetId: anchorRecord.id, recovered: false }
  }

  // A cold unpaged descendant anchor that is not known deleted remains the send target until
  // paged in or refused with 409 message_deleted (preserves manual paging and error resilience for live cold links).
  if (!anchorKnownDeleted && !anchorRecord && (input.hasMore || input.hasNewer || input.hasOlder)) {
    return { status: 'ready', targetId: input.anchorMessageId, recovered: false }
  }

  if (input.error) return { status: 'error' }
  if (input.loading) return { status: 'loading', action: 'none' }

  // Do not guess "newest live" while newer pages or trimmed live messages remain unloaded.
  if (input.hasMore || input.hasNewer) {
    return { status: 'loading', action: 'load_latest' }
  }

  // Tail is completely loaded; pick the newest live Message (messages are ascending by created_seq).
  for (let i = input.messages.length - 1; i >= 0; i--) {
    const m = input.messages[i]
    if (!m.deleted && !deletedIds?.has(m.id) && !(anchorKnownDeleted && m.id === input.anchorMessageId)) {
      return { status: 'ready', targetId: m.id, recovered: true }
    }
  }

  // No live Message in the loaded window; check older pages before concluding none remain.
  if (input.hasOlder) {
    return { status: 'loading', action: 'load_older' }
  }

  return { status: 'none_live', reason: REPLY_NO_LIVE_MESSAGE_REASON }
}

/** Picks the next focusable Message ID after deleting `deletedId`, or null to fall back to the Composer. */
export function resolvePostDeleteFocusId(
  focusableIds: readonly string[],
  deletedId: string,
): string | null {
  const index = focusableIds.indexOf(deletedId)
  if (index === -1) return focusableIds.at(-1) ?? null
  return focusableIds[index + 1] ?? focusableIds[index - 1] ?? null
}
