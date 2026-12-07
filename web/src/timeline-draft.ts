import {
  discardAndFocusComposer,
  focusTarget,
  type FocusableTarget,
} from './focus-management'

export type RestoreDecision =
  | { action: 'restore_now' }
  | { action: 'confirm_replace'; clientMessageId: string }

/**
 * Decides whether `編集して送り直す` can restore immediately or must first ask to replace an existing draft
 * (`docs/ui.md` §5 "Send refused": `入力中の下書きを置き換えますか？`).
 */
export function decideEditAndResend(
  clientMessageId: string,
  currentDraft: string,
  currentTopicDraft = '',
): RestoreDecision {
  if (currentDraft.length > 0 || currentTopicDraft.length > 0) {
    return { action: 'confirm_replace', clientMessageId }
  }
  return { action: 'restore_now' }
}

/**
 * Replaces the current Composer draft (and optional Topic-name draft) with the refused send's body
 * (via `setDraft('')` + `restore(id)`) and moves focus to the Composer (`docs/ui.md` §5 "Send refused").
 * Checks `canRestore` first and restores `currentDraft` (and `currentTopicDraft`) if `restore` fails
 * so the user's draft is never lost.
 */
export function confirmReplaceDraftWithFailedSend(
  clientMessageId: string,
  currentDraft: string,
  canRestore: boolean,
  setDraft: (draft: string) => void,
  restore: (id: string) => boolean,
  composer: FocusableTarget | null | undefined,
  topicDraftOptions?: {
    currentTopicDraft: string
    setTopicDraft: (topicDraft: string) => void
  },
): boolean {
  if (!canRestore) return false
  setDraft('')
  topicDraftOptions?.setTopicDraft('')
  const restored = restore(clientMessageId)
  if (!restored) {
    setDraft(currentDraft)
    topicDraftOptions?.setTopicDraft(topicDraftOptions.currentTopicDraft)
    return false
  }
  focusTarget(composer)
  return true
}

export type TimelineDraftControllerOptions = {
  getDraft: () => string
  setDraft: (draft: string) => void
  getTopicDraft?: () => string
  setTopicDraft?: (topicDraft: string) => void
  discard: (clientMessageId: string) => void
  restore: (clientMessageId: string) => boolean
  canRestore: (clientMessageId: string) => boolean
  getComposerRef: () => FocusableTarget | null | undefined
  getConfirmReplaceId: () => string | null
  setConfirmReplaceId: (id: string | null) => void
  afterUpdate: () => Promise<void>
}

/**
 * Layer-3 controller coordinating failed-send discard, edit-and-resend restore and
 * draft-replacement confirmation across Timeline, TopicView and ReplyPanel (`docs/ui.md` §5, §6).
 */
export function createTimelineDraftController(options: TimelineDraftControllerOptions) {
  function handleDiscard(clientMessageId: string): void {
    discardAndFocusComposer(clientMessageId, options.discard, options.getComposerRef())
  }

  function handleRestoreRequest(clientMessageId: string): void {
    const decision = decideEditAndResend(
      clientMessageId,
      options.getDraft(),
      options.getTopicDraft?.() ?? '',
    )
    if (decision.action === 'restore_now') {
      if (options.restore(clientMessageId)) {
        focusTarget(options.getComposerRef())
      }
      return
    }
    options.setConfirmReplaceId(decision.clientMessageId)
  }

  function handleConfirmReplace(): void {
    const id = options.getConfirmReplaceId()
    options.setConfirmReplaceId(null)
    if (!id) return
    const topicDraftOptions =
      options.getTopicDraft && options.setTopicDraft
        ? {
            currentTopicDraft: options.getTopicDraft(),
            setTopicDraft: options.setTopicDraft,
          }
        : undefined
    if (
      confirmReplaceDraftWithFailedSend(
        id,
        options.getDraft(),
        options.canRestore(id),
        options.setDraft,
        options.restore,
        null,
        topicDraftOptions,
      )
    ) {
      void options.afterUpdate().then(() => {
        if (options.getConfirmReplaceId() === null) focusTarget(options.getComposerRef())
      })
    }
  }

  function handleCancelReplace(): void {
    options.setConfirmReplaceId(null)
  }

  return {
    handleDiscard,
    handleRestoreRequest,
    handleConfirmReplace,
    handleCancelReplace,
  }
}

export type TimelineDraftController = ReturnType<typeof createTimelineDraftController>
