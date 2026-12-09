import { describe, expect, it, vi } from 'vitest'
import {
  focusAfterPanelClose,
  focusDialogOnOpen,
  restoreFocusAfterDialogClose,
  stepDialogTab,
} from './dialog-focus'

describe('dialog-focus: dialog open, Tab trap, dialog close and panel close focus (docs/ui.md §2, §6, §9)', () => {
  it('returns focus to the panel invoker on close, or falls back to the main Composer if the invoker is gone', () => {
    const invoker = { focus: vi.fn(), isConnected: true }
    const composer = { focus: vi.fn(), isConnected: true }

    focusAfterPanelClose(invoker, composer)
    expect(invoker.focus).toHaveBeenCalledOnce()
    expect(composer.focus).not.toHaveBeenCalled()

    const disconnectedInvoker = { focus: vi.fn(), isConnected: false }
    focusAfterPanelClose(disconnectedInvoker, composer)
    expect(disconnectedInvoker.focus).not.toHaveBeenCalled()
    expect(composer.focus).toHaveBeenCalledOnce()
  })

  it('moves focus into a modal dialog on open, traps Tab/Shift+Tab, and restores focus to the opener on close', () => {
    const cancelBtn = { focus: vi.fn(), isConnected: true }
    const confirmBtn = { focus: vi.fn(), isConnected: true }
    const dialogEl = { focus: vi.fn(), isConnected: true }
    const opener = { focus: vi.fn(), isConnected: true }

    // Open focuses first connected control
    expect(focusDialogOnOpen([cancelBtn, confirmBtn], dialogEl)).toBe(cancelBtn)
    expect(cancelBtn.focus).toHaveBeenCalledOnce()

    // Tab moves from cancelBtn -> confirmBtn -> wraps back to cancelBtn
    expect(stepDialogTab([cancelBtn, confirmBtn], cancelBtn, false, dialogEl)).toBe(confirmBtn)
    expect(confirmBtn.focus).toHaveBeenCalledOnce()
    expect(stepDialogTab([cancelBtn, confirmBtn], confirmBtn, false, dialogEl)).toBe(cancelBtn)
    expect(cancelBtn.focus).toHaveBeenCalledTimes(2)

    // Shift+Tab wraps from cancelBtn -> confirmBtn -> cancelBtn
    expect(stepDialogTab([cancelBtn, confirmBtn], cancelBtn, true, dialogEl)).toBe(confirmBtn)
    expect(confirmBtn.focus).toHaveBeenCalledTimes(2)
    expect(stepDialogTab([cancelBtn, confirmBtn], confirmBtn, true, dialogEl)).toBe(cancelBtn)

    // Close restores focus to opener, or fallback when opener is disconnected
    expect(restoreFocusAfterDialogClose(opener, dialogEl)).toBe(true)
    expect(opener.focus).toHaveBeenCalledOnce()

    const goneOpener = { focus: vi.fn(), isConnected: false }
    const fallbackComposer = { focus: vi.fn(), isConnected: true }
    expect(restoreFocusAfterDialogClose(goneOpener, fallbackComposer)).toBe(true)
    expect(goneOpener.focus).not.toHaveBeenCalled()
    expect(fallbackComposer.focus).toHaveBeenCalledOnce()
  })

  it('focusDialogOnOpen skips a disabled first control and falls back to the dialog when all controls are disabled', () => {
    const disabledFirst = { focus: vi.fn(), isConnected: true, disabled: true }
    const firstEnabled = { focus: vi.fn(), isConnected: true }
    const secondEnabled = { focus: vi.fn(), isConnected: true }
    const dialogEl = { focus: vi.fn(), isConnected: true }

    expect(focusDialogOnOpen([disabledFirst, firstEnabled, secondEnabled], dialogEl)).toBe(firstEnabled)
    expect(disabledFirst.focus).not.toHaveBeenCalled()
    expect(firstEnabled.focus).toHaveBeenCalledOnce()
    expect(secondEnabled.focus).not.toHaveBeenCalled()
    expect(dialogEl.focus).not.toHaveBeenCalled()

    const disabledSecond = { focus: vi.fn(), isConnected: true, disabled: true }
    expect(focusDialogOnOpen([disabledFirst, disabledSecond], dialogEl)).toBe(dialogEl)
    expect(disabledFirst.focus).not.toHaveBeenCalled()
    expect(disabledSecond.focus).not.toHaveBeenCalled()
    expect(dialogEl.focus).toHaveBeenCalledOnce()
  })

  it('stepDialogTab skips disabled controls, including when the active element is disabled', () => {
    const disabledFirst = { focus: vi.fn(), isConnected: true, disabled: true }
    const firstBtn = { focus: vi.fn(), isConnected: true }
    const disabledMiddle = { focus: vi.fn(), isConnected: true, disabled: true }
    const secondBtn = { focus: vi.fn(), isConnected: true }
    const thirdBtn = { focus: vi.fn(), isConnected: true }
    const disabledLast = { focus: vi.fn(), isConnected: true, disabled: true }
    const dialogEl = { focus: vi.fn(), isConnected: true }
    const controls = [disabledFirst, firstBtn, disabledMiddle, secondBtn, thirdBtn, disabledLast]

    // Forward Tab skips disabledMiddle and wraps past disabledLast/disabledFirst
    expect(stepDialogTab(controls, firstBtn, false, dialogEl)).toBe(secondBtn)
    expect(secondBtn.focus).toHaveBeenCalledOnce()
    expect(stepDialogTab(controls, thirdBtn, false, dialogEl)).toBe(firstBtn)
    expect(firstBtn.focus).toHaveBeenCalledOnce()

    // Shift+Tab skips disabledMiddle and wraps past disabledFirst/disabledLast
    expect(stepDialogTab(controls, secondBtn, true, dialogEl)).toBe(firstBtn)
    expect(firstBtn.focus).toHaveBeenCalledTimes(2)
    expect(stepDialogTab(controls, firstBtn, true, dialogEl)).toBe(thirdBtn)
    expect(thirdBtn.focus).toHaveBeenCalledOnce()

    // Active element itself is disabled inside focusables: steps forward/backward to the nearest enabled control
    expect(stepDialogTab(controls, disabledMiddle, false, dialogEl)).toBe(secondBtn)
    expect(secondBtn.focus).toHaveBeenCalledTimes(2)
    expect(stepDialogTab(controls, disabledMiddle, true, dialogEl)).toBe(firstBtn)
    expect(firstBtn.focus).toHaveBeenCalledTimes(3)
    expect(stepDialogTab(controls, disabledFirst, false, dialogEl)).toBe(firstBtn)
    expect(stepDialogTab(controls, disabledFirst, true, dialogEl)).toBe(thirdBtn)

    // Active element is disabled and already excluded from focusables (e.g. :not(:disabled) selector)
    const excludedDisabledActive = { focus: vi.fn(), isConnected: true, disabled: true }
    expect(stepDialogTab([firstBtn, secondBtn, thirdBtn], excludedDisabledActive, false, dialogEl)).toBe(firstBtn)
    expect(stepDialogTab([firstBtn, secondBtn, thirdBtn], excludedDisabledActive, true, dialogEl)).toBe(thirdBtn)
    expect(excludedDisabledActive.focus).not.toHaveBeenCalled()

    // All controls disabled (including active): falls back to dialog container
    expect(stepDialogTab([disabledFirst, disabledMiddle], disabledFirst, false, dialogEl)).toBe(dialogEl)
    expect(dialogEl.focus).toHaveBeenCalledOnce()
    expect(disabledFirst.focus).not.toHaveBeenCalled()
    expect(disabledMiddle.focus).not.toHaveBeenCalled()
    expect(disabledLast.focus).not.toHaveBeenCalled()
  })
})
