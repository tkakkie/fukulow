import { describe, expect, it, vi } from 'vitest'
import {
  confirmReplaceDraftWithFailedSend,
  decideEditAndResend,
  discardAndFocusComposer,
  focusIfVisible,
  isTargetVisible,
  resolveChannelListNavigation,
  resolveSkipLinkTargetId,
  submitAndFocusComposer,
  type VisibleFocusableTarget,
} from './focus-management'

describe('focus-management: visibility primitives, skip-link, channel-list and Composer focus (docs/ui.md §2, §5, §6)', () => {
  it('moves focus to the Composer immediately after discarding a failed Message', () => {
    const discard = vi.fn()
    const composer = { focus: vi.fn(), isConnected: true }

    discardAndFocusComposer('c-1', discard, composer)

    expect(discard).toHaveBeenCalledExactlyOnceWith('c-1')
    expect(composer.focus).toHaveBeenCalledOnce()
  })

  it('restores immediately when the Composer draft is empty, asks confirmation when a draft exists, and never loses the draft if restore cannot succeed', () => {
    expect(decideEditAndResend('c-1', '')).toEqual({ action: 'restore_now' })
    expect(decideEditAndResend('c-1', '入力途中の下書き')).toEqual({
      action: 'confirm_replace',
      clientMessageId: 'c-1',
    })

    // 1. Success path: clears draft, restores failed send, focuses Composer
    const setDraft = vi.fn()
    const restore = vi.fn(() => true)
    const composer = { focus: vi.fn(), isConnected: true }

    expect(confirmReplaceDraftWithFailedSend('c-1', '入力途中の下書き', true, setDraft, restore, composer)).toBe(true)
    expect(setDraft).toHaveBeenCalledExactlyOnceWith('')
    expect(restore).toHaveBeenCalledExactlyOnceWith('c-1')
    expect(composer.focus).toHaveBeenCalledOnce()

    // 2. Pending send no longer restorable (canRestore = false): never clears draft
    const setDraftBlocked = vi.fn()
    const restoreBlocked = vi.fn(() => false)
    const composerBlocked = { focus: vi.fn(), isConnected: true }
    expect(
      confirmReplaceDraftWithFailedSend('c-1', '大事な下書き', false, setDraftBlocked, restoreBlocked, composerBlocked),
    ).toBe(false)
    expect(setDraftBlocked).not.toHaveBeenCalled()
    expect(restoreBlocked).not.toHaveBeenCalled()
    expect(composerBlocked.focus).not.toHaveBeenCalled()

    // 3. Controller rejects restore at call time: restores original draft so nothing is lost
    const drafts: string[] = ['大事な下書き']
    const setDraftRollback = vi.fn((d: string) => {
      drafts.push(d)
    })
    const restoreFailed = vi.fn(() => false)
    expect(
      confirmReplaceDraftWithFailedSend(
        'c-1',
        '大事な下書き',
        true,
        setDraftRollback,
        restoreFailed,
        composerBlocked,
      ),
    ).toBe(false)
    expect(drafts.at(-1)).toBe('大事な下書き')
    expect(composerBlocked.focus).not.toHaveBeenCalled()
  })

  it('resolves the skip link target ID to the visible primary region at every phone level and desktop/tablet breakpoint', () => {
    // Phone (< 600px): targets the active screen's region at each level
    expect(resolveSkipLinkTargetId({ viewport: 'phone', mobileLevel: 'channels', panelOpen: false })).toBe(
      'channel-content',
    )
    expect(resolveSkipLinkTargetId({ viewport: 'phone', mobileLevel: 'channels', panelOpen: true })).toBe(
      'channel-content',
    )
    expect(resolveSkipLinkTargetId({ viewport: 'phone', mobileLevel: 'view', panelOpen: false })).toBe('main-content')
    expect(resolveSkipLinkTargetId({ viewport: 'phone', mobileLevel: 'panel', panelOpen: true })).toBe('panel-content')
    expect(resolveSkipLinkTargetId({ viewport: 'phone', mobileLevel: 'panel', panelOpen: false })).toBe(
      'main-content',
    )

    // Tablet and desktop (>= 600px): main-content stays visible across all mobileLevel and panelOpen states
    for (const viewport of ['tablet', 'desktop'] as const) {
      for (const mobileLevel of ['channels', 'view', 'panel'] as const) {
        for (const panelOpen of [false, true]) {
          expect(resolveSkipLinkTargetId({ viewport, mobileLevel, panelOpen })).toBe('main-content')
        }
      }
    }
  })

  it('opens the Channel drawer only at tablet widths and focuses the Channel list on チャンネル一覧へ', () => {
    // Phone (< 600px): switches to 'channels' screen without opening tablet drawer
    expect(resolveChannelListNavigation('phone')).toEqual({ drawerOpen: false, mobileLevel: 'channels' })
    // Tablet (600-959px): opens the Channel drawer
    expect(resolveChannelListNavigation('tablet')).toEqual({ drawerOpen: true, mobileLevel: 'channels' })
    // Desktop (>= 960px): Channel column is permanently visible, drawer stays closed
    expect(resolveChannelListNavigation('desktop')).toEqual({ drawerOpen: false, mobileLevel: 'channels' })

    const visibleHeading = {
      focus: vi.fn(),
      isConnected: true,
      getClientRects: () => [{ width: 260, height: 20 }],
    }
    expect(focusIfVisible(visibleHeading, () => ({ display: 'block', visibility: 'visible' }))).toBe(true)
    expect(visibleHeading.focus).toHaveBeenCalledOnce()
  })

  it('focusIfVisible guards against hidden headings and focuses only when rendered and visible', () => {
    const visibleRects = () => [{ width: 260, height: 20 }]
    const visibleStyle = () => ({ display: 'block', visibility: 'visible' })

    // Null / undefined / disconnected / disabled / [hidden]
    expect(focusIfVisible(null, visibleStyle)).toBe(false)
    expect(focusIfVisible(undefined, visibleStyle)).toBe(false)

    const disconnected: VisibleFocusableTarget = { focus: vi.fn(), isConnected: false, getClientRects: visibleRects }
    expect(focusIfVisible(disconnected, visibleStyle)).toBe(false)
    expect(disconnected.focus).not.toHaveBeenCalled()

    const disabled: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      disabled: true,
      getClientRects: visibleRects,
    }
    expect(focusIfVisible(disabled, visibleStyle)).toBe(false)
    expect(disabled.focus).not.toHaveBeenCalled()

    const hiddenAttr: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      hidden: true,
      getClientRects: visibleRects,
    }
    expect(focusIfVisible(hiddenAttr, visibleStyle)).toBe(false)
    expect(hiddenAttr.focus).not.toHaveBeenCalled()

    const hiddenAncestor: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      closest: (sel) => (sel.includes('[inert]') ? {} : null),
      getClientRects: visibleRects,
    }
    expect(focusIfVisible(hiddenAncestor, visibleStyle)).toBe(false)
    expect(hiddenAncestor.focus).not.toHaveBeenCalled()

    // Computed display: none, visibility: hidden, visibility: collapse
    const displayNone: VisibleFocusableTarget = { focus: vi.fn(), isConnected: true, getClientRects: visibleRects }
    expect(focusIfVisible(displayNone, () => ({ display: 'none', visibility: 'visible' }))).toBe(false)
    expect(displayNone.focus).not.toHaveBeenCalled()

    const visibilityHidden: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      getClientRects: visibleRects,
    }
    expect(focusIfVisible(visibilityHidden, () => ({ display: 'block', visibility: 'hidden' }))).toBe(false)
    expect(visibilityHidden.focus).not.toHaveBeenCalled()

    const visibilityCollapse: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      getClientRects: visibleRects,
    }
    expect(focusIfVisible(visibilityCollapse, () => ({ display: 'block', visibility: 'collapse' }))).toBe(false)
    expect(visibilityCollapse.focus).not.toHaveBeenCalled()

    // Ancestor display: none (empty getClientRects) or zero-size box
    const closedDrawerHeading: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      getClientRects: () => [],
    }
    expect(isTargetVisible(closedDrawerHeading, visibleStyle)).toBe(false)
    expect(focusIfVisible(closedDrawerHeading, visibleStyle)).toBe(false)
    expect(closedDrawerHeading.focus).not.toHaveBeenCalled()

    const zeroWidth: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      getClientRects: () => [{ width: 0, height: 20 }],
    }
    expect(focusIfVisible(zeroWidth, visibleStyle)).toBe(false)
    expect(zeroWidth.focus).not.toHaveBeenCalled()

    const zeroHeight: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      getClientRects: () => [{ width: 260, height: 0 }],
    }
    expect(focusIfVisible(zeroHeight, visibleStyle)).toBe(false)
    expect(zeroHeight.focus).not.toHaveBeenCalled()

    // Visible heading: non-zero box and visible style -> focuses once
    const visibleHeading: VisibleFocusableTarget = {
      focus: vi.fn(),
      isConnected: true,
      closest: () => null,
      getClientRects: visibleRects,
    }
    expect(isTargetVisible(visibleHeading, visibleStyle)).toBe(true)
    expect(focusIfVisible(visibleHeading, visibleStyle)).toBe(true)
    expect(visibleHeading.focus).toHaveBeenCalledOnce()
  })

  it('submitAndFocusComposer reports a rejected submission while keeping synchronous Composer focus', async () => {
    const failure = new Error('submission failed')
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const composer = { focus: vi.fn(), isConnected: true }
    try {
      submitAndFocusComposer(() => Promise.reject(failure), composer)
      expect(composer.focus).toHaveBeenCalledOnce()
      await Promise.resolve()
      expect(report).toHaveBeenCalledExactlyOnceWith(failure)
      expect(composer.focus).toHaveBeenCalledOnce()
    } finally { report.mockRestore() }
  })

  it('submitAndFocusComposer focuses the submitted Composer synchronously and never steals focus when send settles later', async () => {
    let resolveSend!: (ok: boolean) => void
    const onsubmit = vi.fn(
      () =>
        new Promise<boolean>((r) => {
          resolveSend = r
        }),
    )
    const composer = { focus: vi.fn(), isConnected: true }

    submitAndFocusComposer(onsubmit, composer)
    expect(onsubmit).toHaveBeenCalledOnce()
    expect(composer.focus).toHaveBeenCalledOnce()

    composer.focus.mockClear()
    resolveSend(true)
    await Promise.resolve()
    await Promise.resolve()
    expect(composer.focus).not.toHaveBeenCalled()
  })
})
