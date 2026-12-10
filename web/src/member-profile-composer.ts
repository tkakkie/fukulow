export type MentionComposerTarget = {
  readonly disabled?: boolean
  readonly selectionStart?: number | null
  focus(): void
  setSelectionRange?(start: number, end: number): void
}

/**
 * Inserts a `@{member:<id>} ` token at `caret` without replacing existing draft text.
 */
export function insertMentionTokenAtCaret(
  draft: string,
  memberId: string,
  caret?: number | null,
): { readonly body: string; readonly caret: number } {
  const pos =
    caret === null || caret === undefined || !Number.isFinite(caret)
      ? draft.length
      : Math.max(0, Math.min(draft.length, Math.trunc(caret)))
  const token = `@{member:${memberId}} `
  return {
    body: draft.slice(0, pos) + token + draft.slice(pos),
    caret: pos + token.length,
  }
}

/**
 * Inserts a `@{member:<id>} ` token into the target Composer draft at the current caret,
 * then focuses the Composer and places the caret after the inserted token.
 * Fences both the draft update and post-update focus/caret restoration.
 */
export function applyMentionToComposer(options: {
  readonly memberId: string
  readonly getDraft: () => string
  readonly setDraft: (draft: string) => void
  readonly getComposer: () => MentionComposerTarget | null | undefined
  readonly isCurrent?: () => boolean
  readonly afterUpdate: () => Promise<void>
}): boolean {
  if (!options.memberId) return false
  if (options.isCurrent && !options.isCurrent()) return false
  const composer = options.getComposer()
  if (composer?.disabled) return false
  const next = insertMentionTokenAtCaret(options.getDraft(), options.memberId, composer?.selectionStart)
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
