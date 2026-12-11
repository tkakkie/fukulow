import {
  IME_COMPOSING_KEY_CODE,
  isImeComposing,
  matchComposerShortcut,
  matchMessageRowShortcut,
  matchesShortcut,
  type KeyEventLike,
} from './keymap-match'
import { messageWritesEnabled as defaultMessageWritesEnabled } from './message-writes'

export { IME_COMPOSING_KEY_CODE, isImeComposing, type KeyEventLike }

/**
 * True when a Composer keydown event should submit the Message (`docs/ui.md` §6, §9):
 * plain `Enter` without modifiers, not repeated, not `defaultPrevented`, and not while the IME is composing.
 */
export function shouldSubmitOnEnter(event: KeyEventLike): boolean {
  if (event.repeat) return false
  return matchComposerShortcut(event, false) === 'composer-send'
}

/**
 * True when a repeated plain `Enter` keydown reaches the Composer (e.g. holding `Enter` on a format button
 * after focus returns to the textarea): prevent default so it neither submits nor inserts a newline.
 */
export function isRepeatedSubmitEnter(event: KeyEventLike): boolean {
  return Boolean(event.repeat) && matchComposerShortcut(event, false) === 'composer-send'
}

/**
 * True when an `Escape` keydown event should close the topmost layer or return focus (`docs/ui.md` §9):
 * plain `Escape` without modifiers, not `defaultPrevented`, and not while the IME is composing.
 */
export function shouldCloseOnEscape(event: KeyEventLike): boolean {
  return matchesShortcut('close-layer', event, 'any')
}

/**
 * True when a keydown event matches the `⌘.` (`Ctrl+.` on non-macOS) shortcut to open or close the right panel
 * (`docs/ui.md` §2, §9): exact modifier (`metaKey` XOR `ctrlKey`), no `shiftKey`/`altKey`, not `defaultPrevented`,
 * and not while the IME is composing.
 */
export function shouldTogglePanelShortcut(event: KeyEventLike): boolean {
  return matchesShortcut('toggle-panel', event, 'any')
}

/**
 * Computes the next active tab ID for horizontal ARIA `tablist` keyboard navigation
 * (`ArrowRight`, `ArrowLeft`, `Home`, `End`) (`docs/ui.md` §2, §6, §9).
 */
export function stepTabListKey<T extends string>(
  tabs: readonly T[],
  currentId: T,
  event: KeyEventLike,
): T | null {
  if (tabs.length === 0) return null
  if (event.defaultPrevented || isImeComposing(event)) return null
  if (event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return null

  const idx = Math.max(0, tabs.indexOf(currentId))
  switch (event.key) {
    case 'ArrowRight':
      return tabs[(idx + 1) % tabs.length]
    case 'ArrowLeft':
      return tabs[(idx - 1 + tabs.length) % tabs.length]
    case 'Home':
      return tabs[0]
    case 'End':
      return tabs[tabs.length - 1]
    default:
      return null
  }
}

/**
 * True when pressing `ArrowUp` in an empty Composer (`draft === ''` and `topicDraft === ''`)
 * should move focus to the latest Message row (`docs/ui.md` §9).
 */
export function shouldFocusLatestMessageOnArrowUp(
  event: KeyEventLike,
  draft: string,
  topicDraft = '',
): boolean {
  return matchComposerShortcut(event, draft.length === 0 && topicDraft.length === 0) === 'composer-focus-latest'
}

/**
 * True when pressing `Enter` or `R` (`r`/`R`) on a focused Message row should open its
 * Reply chain (`返信のつながり`) (`docs/ui.md` §9).
 */
export function shouldOpenRepliesFromRowKey(event: KeyEventLike): boolean {
  return matchMessageRowShortcut(event) === 'message-open-replies'
}

/** Plain `L` on a focused Message row copies its Message link (`docs/ui.md` §9). */
export function shouldCopyLinkFromRowKey(event: KeyEventLike): boolean {
  return matchMessageRowShortcut(event) === 'message-copy-link'
}

/** Plain `Q` on a focused Message row quotes it into the current Composer (`docs/ui.md` §9). */
export function shouldQuoteFromRowKey(event: KeyEventLike): boolean {
  return matchMessageRowShortcut(event) === 'message-quote'
}

/** Plain `S` on a focused Message row saves or unsaves the Message (`docs/ui.md` §9). */
export function shouldToggleSaveFromRowKey(event: KeyEventLike): boolean {
  return matchMessageRowShortcut(event) === 'message-toggle-save'
}

/** Plain `E` on a focused Message row starts inline Edit when edit writes are enabled and allowed. */
export function shouldEditFromRowKey(
  event: KeyEventLike,
  writesEnabled = defaultMessageWritesEnabled,
): boolean {
  return matchMessageRowShortcut(event, { messageWritesEnabled: writesEnabled }) === 'message-edit'
}

/** Plain `Delete` on a focused Message row opens Delete confirmation when delete writes are enabled and allowed. */
export function shouldDeleteFromRowKey(
  event: KeyEventLike,
  writesEnabled = defaultMessageWritesEnabled,
): boolean {
  return matchMessageRowShortcut(event, { messageWritesEnabled: writesEnabled }) === 'message-delete'
}

/**
 * Computes the next Message row index for vertical keyboard navigation
 * (`ArrowUp`, `ArrowDown`, `Home`, `End`) on a focused Message row (`docs/ui.md` §9).
 */
export function stepMessageRowIndex(
  currentIndex: number,
  totalRows: number,
  event: KeyEventLike,
): number | null {
  if (totalRows <= 0 || currentIndex < 0 || currentIndex >= totalRows) return null
  switch (matchMessageRowShortcut(event)) {
    case 'message-prev':
      return Math.max(0, currentIndex - 1)
    case 'message-next':
      return Math.min(totalRows - 1, currentIndex + 1)
    case 'message-first':
      return 0
    case 'message-last':
      return totalRows - 1
    default:
      return null
  }
}

/**
 * Resolves which focusable Message row ID receives `tabindex="0"` in a roving-tabindex timeline (`docs/ui.md` §9):
 * keeps `activeId` while it remains in `messageIds`, otherwise defaults to the latest Message.
 */
export function resolveRovingMessageId(
  messageIds: readonly string[],
  activeId: string | null,
): string | null {
  if (messageIds.length === 0) return null
  if (activeId !== null && messageIds.includes(activeId)) return activeId
  return messageIds[messageIds.length - 1]
}

/** The autocomplete consumes keys only while a suggestion list is open. */
export function mentionKey(event: KeyEventLike): 'accept' | 'next' | 'previous' | 'dismiss' | null {
  if (event.defaultPrevented || isImeComposing(event) || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return null
  switch (event.key) {
    case 'Enter': return 'accept'
    case 'ArrowDown': return 'next'
    case 'ArrowUp': return 'previous'
    case 'Escape': return 'dismiss'
    default: return null
  }
}

/** The emoji autocomplete consumes keys only while its suggestion list is open. */
export function emojiKey(event: KeyEventLike): 'accept' | 'next' | 'previous' | 'dismiss' | null {
  if (event.defaultPrevented || isImeComposing(event) || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return null
  switch (event.key) {
    case 'Enter':
    case 'Tab':
      return 'accept'
    case 'ArrowDown': return 'next'
    case 'ArrowUp': return 'previous'
    case 'Escape': return 'dismiss'
    default: return null
  }
}
