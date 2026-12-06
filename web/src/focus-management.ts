import type { ViewportClass } from './breakpoints'

export type FocusableTarget = {
  focus(): void
  isConnected?: boolean
  disabled?: boolean
}

export type ComputedVisibilityStyle = {
  readonly display?: string
  readonly visibility?: string
}

export type VisibleFocusableTarget = FocusableTarget & {
  readonly hidden?: boolean | string
  readonly closest?: (selector: string) => unknown
  readonly getClientRects?: () => ArrayLike<{ readonly width: number; readonly height: number }>
}

export type MobileLevel = 'channels' | 'view' | 'panel'
export type SkipLinkTargetId = 'channel-content' | 'main-content' | 'panel-content'

/**
 * Resolves the ID of the currently visible primary region for the page skip link (`メッセージへ移動`)
 * across desktop/tablet (`>= 600px`) and phone (`< 600px`) levels (`docs/ui.md` §3, §6).
 */
export function resolveSkipLinkTargetId(options: {
  viewport: ViewportClass
  mobileLevel: MobileLevel
  panelOpen: boolean
}): SkipLinkTargetId {
  if (options.viewport !== 'phone') {
    return 'main-content'
  }
  if (options.mobileLevel === 'panel' && options.panelOpen) {
    return 'panel-content'
  }
  if (options.mobileLevel === 'channels') {
    return 'channel-content'
  }
  return 'main-content'
}

/**
 * Resolves the responsive layout state for `チャンネル一覧へ` (`docs/ui.md` §3, §5):
 * opens the Channel drawer only at tablet widths (`600-959px`), enters the `'channels'`
 * screen level for phone (`< 600px`), and keeps desktop (`>= 960px`) drawer-free.
 */
export function resolveChannelListNavigation(viewport: ViewportClass): {
  drawerOpen: boolean
  mobileLevel: MobileLevel
} {
  return {
    drawerOpen: viewport === 'tablet',
    mobileLevel: 'channels',
  }
}

export type RestoreDecision =
  | { action: 'restore_now' }
  | { action: 'confirm_replace'; clientMessageId: string }

/**
 * Focuses `target` if present, connected and not disabled (`docs/ui.md` §2, §5, §6).
 * Returns true when `.focus()` was called.
 */
export function focusTarget(target: FocusableTarget | null | undefined): boolean {
  if (!target || target.isConnected === false || target.disabled === true) return false
  target.focus()
  return true
}

function defaultComputedStyle(target: VisibleFocusableTarget): ComputedVisibilityStyle | null {
  if (typeof Element === 'undefined' || !(target instanceof Element)) return null
  const viewStyle = target.ownerDocument?.defaultView?.getComputedStyle
  if (typeof viewStyle === 'function') return viewStyle.call(target.ownerDocument.defaultView, target)
  if (typeof getComputedStyle === 'function') return getComputedStyle(target)
  return null
}

/**
 * Checks whether `target` is connected, enabled, and actually rendered with non-zero layout boxes
 * (neither `display: none`, `visibility: hidden`/`collapse`, `[hidden]`/`[inert]`/`[aria-hidden="true"]`,
 * nor zero-size via `getClientRects`) so focus never moves to a hidden element (`docs/ui.md` §5, §6).
 */
export function isTargetVisible(
  target: VisibleFocusableTarget | null | undefined,
  getStyle: (el: VisibleFocusableTarget) => ComputedVisibilityStyle | null | undefined = defaultComputedStyle,
): boolean {
  if (!target || target.isConnected === false || target.disabled === true || Boolean(target.hidden)) {
    return false
  }
  if (typeof target.closest === 'function' && target.closest('[hidden], [inert], [aria-hidden="true"]')) {
    return false
  }
  const style = getStyle(target)
  if (style && (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse')) {
    return false
  }
  if (typeof target.getClientRects !== 'function') {
    return false
  }
  const rects = target.getClientRects()
  for (let i = 0; i < rects.length; i++) {
    const rect = rects[i]
    if (rect && rect.width > 0 && rect.height > 0) {
      return true
    }
  }
  return false
}

/**
 * Focuses `target` only when `isTargetVisible(target)` holds (`docs/ui.md` §5 C9 `チャンネル一覧へ`).
 * Returns true when `.focus()` was called.
 */
export function focusIfVisible(
  target: VisibleFocusableTarget | null | undefined,
  getStyle?: (el: VisibleFocusableTarget) => ComputedVisibilityStyle | null | undefined,
): boolean {
  if (!isTargetVisible(target, getStyle)) return false
  return focusTarget(target)
}

/**
 * Discards a failed send and moves focus to the Composer (`docs/ui.md` §5 "After 破棄", §6).
 */
export function discardAndFocusComposer(
  clientMessageId: string,
  discard: (id: string) => void,
  composer: FocusableTarget | null | undefined,
): void {
  discard(clientMessageId)
  focusTarget(composer)
}

/**
 * Submits a Composer draft and keeps focus in its own textarea immediately at submit time
 * (`docs/ui.md` §3, §6), never asynchronously when the HTTP send settles (which would steal
 * focus after the user has moved focus elsewhere or into a remounted view's Composer).
 */
export function submitAndFocusComposer(
  onsubmit: () => Promise<boolean>,
  composer: FocusableTarget | null | undefined,
): void {
  void onsubmit().catch(console.error)
  focusTarget(composer)
}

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
