import { insertQuoteAtCaret } from './message-quote'

export type QuoteComposerTarget = {
  readonly disabled?: boolean
  readonly selectionStart?: number | null
  focus(): void
  setSelectionRange?(start: number, end: number): void
}

export type PaletteQuoteView = {
  readonly organizationId: string
  readonly channelId: string
  readonly topicId: string | null
  readonly replyAnchorId: string | null
  readonly surface: 'main' | 'reply'
  readonly searchOpen: boolean
}

export function matchesPaletteQuoteView(
  target: PaletteQuoteView,
  current: PaletteQuoteView,
): boolean {
  if (
    target.organizationId !== current.organizationId ||
    target.channelId !== current.channelId
  ) {
    return false
  }
  if (target.surface === 'reply') {
    return target.replyAnchorId !== null && target.replyAnchorId === current.replyAnchorId
  }
  return !current.searchOpen && target.topicId === current.topicId
}

/**
 * Inserts a formatted quote into the active Composer draft at the current caret,
 * then focuses the Composer and places the caret after the inserted quote.
 * Fences both the draft update and the post-update focus/caret restoration.
 */
export function applyQuoteToComposer(options: {
  readonly quoteText: string | null
  readonly getDraft: () => string
  readonly setDraft: (draft: string) => void
  readonly getComposer: () => QuoteComposerTarget | null | undefined
  readonly isCurrent?: () => boolean
  readonly afterUpdate: () => Promise<void>
}): boolean {
  if (!options.quoteText) return false
  if (options.isCurrent && !options.isCurrent()) return false
  const composer = options.getComposer()
  if (composer?.disabled) return false
  const next = insertQuoteAtCaret(options.getDraft(), options.quoteText, composer?.selectionStart)
  options.setDraft(next.body)
  void options.afterUpdate().then(() => {
    if (options.isCurrent && !options.isCurrent()) return
    const currentComposer = options.getComposer()
    if (!currentComposer || currentComposer.disabled) return
    currentComposer.focus()
    currentComposer.setSelectionRange?.(next.caret, next.caret)
  })
  return true
}
