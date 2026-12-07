import { expect, test } from '@playwright/test'

type DialogTestWindow = {
  __closeAndReopenPrimary: () => void
  __closeReopenRemoveACloseFocusB: () => void
  __closeFocusBReopenClose: () => void
  __replacePrimaryState: (title: string) => void
  __removeRemovableOpener: () => void
  __unmountUpperDialog: () => void
  __hideUpperOpener: () => void
  __openStackABC: () => void
  __unmountStackC: () => void
  __closeAndUnmountPrimary: () => void
  __removeOpenerCloseAndReplaceFallback: () => void
  __removeOpenerCloseAndUnmountPrimary: () => void
  __removeOpenerCloseAndClearFallback: () => void
  __removeOpenerCloseClearFallbackAndUnmountPrimary: () => void
}

function getActiveTestIdOrTag() {
  const active = document.activeElement
  return active?.getAttribute('data-testid') ?? active?.tagName ?? null
}

test('case 1: quick close and reopen preserves original opener focus on subsequent close (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const opener = page.getByTestId('opener-btn')
  await opener.focus()
  await expect(opener).toBeFocused()
  await opener.click()

  const dialog = page.locator('dialog:modal')
  await expect(dialog).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  // Close and reopen before the close focus-restore tick runs.
  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__closeAndReopenPrimary()
  })

  await expect(dialog).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  // Subsequent close must return focus to the original opener, not returnFocusFallback.
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('opener-btn')
})

test('case 2: unmounting top stacked Dialog returns focus into the lower modal dialog (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const lowerOpener = page.getByTestId('lower-opener-btn')
  await lowerOpener.focus()
  await lowerOpener.click()

  const lowerDialog = page.getByRole('dialog', { name: '下のダイアログ', exact: true })
  const upperOpener = page.getByTestId('upper-opener-btn')
  await expect(lowerDialog).toBeVisible()
  await expect(upperOpener).toBeFocused()

  await upperOpener.click()
  const upperDialog = page.getByRole('dialog', { name: '上のダイアログ', exact: true })
  await expect(upperDialog).toBeVisible()
  await expect(page.locator('dialog:modal')).toHaveCount(2)
  await expect(upperDialog.getByRole('button', { name: '閉じる', exact: true })).toBeFocused()

  // Unmount the top Dialog component directly while open stays true.
  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__unmountUpperDialog()
  })

  await expect(upperDialog).toHaveCount(0)
  await expect(lowerDialog).toBeVisible()
  await expect(page.locator('dialog:modal')).toHaveCount(1)

  await expect
    .poll(() =>
      page.evaluate(() => {
        const lower = document.querySelector('dialog:modal')
        const active = document.activeElement
        return {
          inLowerDialog: Boolean(lower && active && lower.contains(active)),
          activeTarget: active?.getAttribute('data-testid') ?? active?.tagName ?? null,
        }
      }),
    )
    .toEqual({ inLowerDialog: true, activeTarget: 'upper-opener-btn' })
})

test('case 3: replacing parent state while open stays true keeps native dialog modal and traps Tab (#1421)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const opener = page.getByTestId('opener-btn')
  await opener.focus()
  await opener.click()

  const modalDialog = page.locator('dialog:modal')
  const input = page.getByTestId('primary-input')
  const cancelBtn = modalDialog.getByRole('button', { name: 'キャンセル', exact: true })
  const confirmBtn = modalDialog.getByRole('button', { name: '確定', exact: true })

  await expect(modalDialog).toHaveCount(1)
  await expect(input).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__replacePrimaryState('更新後ダイアログ')
  })

  await expect(modalDialog).toHaveCount(1)
  await expect(modalDialog).toHaveAttribute('aria-label', '更新後ダイアログ')
  await expect(input).toBeFocused()

  // Tab and Shift+Tab stay trapped inside the modal dialog.
  await page.keyboard.press('Tab')
  await expect(cancelBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(confirmBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(input).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(confirmBtn).toBeFocused()
  expect(
    await page.evaluate(() => {
      const dialog = document.querySelector('dialog:modal')
      return Boolean(dialog && document.activeElement && dialog.contains(document.activeElement))
    }),
  ).toBe(true)

  await page.keyboard.press('Escape')
  await expect(modalDialog).toHaveCount(0)
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('opener-btn')
})

test('case 4: ordinary close restores opener, removed opener uses fallback, Escape closes unless composing', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const opener = page.getByTestId('opener-btn')
  const modalDialog = page.locator('dialog:modal')
  const input = page.getByTestId('primary-input')

  // Ordinary open and Escape close restores focus to opener.
  await opener.focus()
  await opener.click()
  await expect(modalDialog).toHaveCount(1)
  await expect(input).toBeFocused()

  // Escape while IME is composing must not close the dialog.
  await input.evaluate((el) => {
    for (const init of [
      { key: 'Escape', isComposing: true },
      { key: 'Escape', keyCode: 229 },
    ]) {
      const ev = new KeyboardEvent('keydown', {
        key: init.key,
        bubbles: true,
        cancelable: true,
        isComposing: Boolean(init.isComposing),
      })
      if (init.keyCode !== undefined) {
        Object.defineProperty(ev, 'keyCode', { value: init.keyCode })
        Object.defineProperty(ev, 'which', { value: init.keyCode })
      }
      el.dispatchEvent(ev)
    }
  })
  await expect(modalDialog).toHaveCount(1)
  await expect(input).toBeFocused()

  // Ordinary Escape closes the dialog and restores focus to opener.
  await page.keyboard.press('Escape')
  await expect(modalDialog).toHaveCount(0)
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('opener-btn')

  // When the opener is removed before close, focus moves to returnFocusFallback.
  const removableOpener = page.getByTestId('removable-opener-btn')
  await removableOpener.focus()
  await removableOpener.click()
  await expect(modalDialog).toHaveCount(1)
  await expect(input).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__removeRemovableOpener()
  })
  await expect(removableOpener).toHaveCount(0)

  await page.keyboard.press('Escape')
  await expect(modalDialog).toHaveCount(0)
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('fallback-btn')
})

test('case 5: unmounting top modal returns focus to next modal in showModal() order, not DOM order (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  // DOM order is B, A, C; open order is A, B, C so B is the active modal under C.
  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__openStackABC()
  })

  const dialogB = page.getByRole('dialog', { name: 'スタックB', exact: true })
  const dialogC = page.getByRole('dialog', { name: 'スタックC', exact: true })
  await expect(page.locator('dialog:modal')).toHaveCount(3)
  await expect(dialogC.getByRole('button', { name: '閉じる', exact: true })).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__unmountStackC()
  })

  await expect(dialogC).toHaveCount(0)
  await expect(page.locator('dialog:modal')).toHaveCount(2)
  await expect(dialogB).toBeVisible()
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('stack-b-btn')
})

test('case 6: unmounting top modal skips hidden opener and focuses a visible control in lower modal (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  await page.getByTestId('lower-opener-btn').click()
  const upperOpener = page.getByTestId('upper-opener-btn')
  await expect(upperOpener).toBeFocused()
  await upperOpener.click()

  const upperDialog = page.getByRole('dialog', { name: '上のダイアログ', exact: true })
  await expect(upperDialog).toBeVisible()
  await expect(page.locator('dialog:modal')).toHaveCount(2)

  // Hide the opener inside the lower dialog before unmounting the top dialog.
  await page.evaluate(() => {
    const w = window as unknown as DialogTestWindow
    w.__hideUpperOpener()
    w.__unmountUpperDialog()
  })

  await expect(upperDialog).toHaveCount(0)
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('lower-visible-btn')
})

test('case 7: deferred restore does not steal focus moved to B after close, reopen, remove A, close (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const removableOpener = page.getByTestId('removable-opener-btn')
  await removableOpener.focus()
  await removableOpener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__closeReopenRemoveACloseFocusB()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await expect(removableOpener).toHaveCount(0)
  // Wait a frame to ensure all deferred microtasks/ticks have settled.
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('other-btn')
})

test('case 8: latest close owns deferred restore across close, focus B, reopen, close (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const opener = page.getByTestId('opener-btn')
  await opener.focus()
  await opener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__closeFocusBReopenClose()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('other-btn')
})

test('case 9: closing and unmounting Dialog in the same task still restores focus to opener (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const opener = page.getByTestId('opener-btn')
  await opener.focus()
  await opener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__closeAndUnmountPrimary()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('opener-btn')
})

test('case 10: replacing returnFocusFallback before deferred restore focuses the new fallback (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const removableOpener = page.getByTestId('removable-opener-btn')
  await removableOpener.focus()
  await removableOpener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__removeOpenerCloseAndReplaceFallback()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await expect(removableOpener).toHaveCount(0)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('replacement-fallback-btn')
})

test('case 11: removing opener, closing, and unmounting Dialog in the same task still restores focus to fallback (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const removableOpener = page.getByTestId('removable-opener-btn')
  await removableOpener.focus()
  await removableOpener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__removeOpenerCloseAndUnmountPrimary()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await expect(removableOpener).toHaveCount(0)
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('fallback-btn')
})

test('case 12: clearing returnFocusFallback to null before deferred restore does not focus stale fallback (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const removableOpener = page.getByTestId('removable-opener-btn')
  await removableOpener.focus()
  await removableOpener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__removeOpenerCloseAndClearFallback()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await expect(removableOpener).toHaveCount(0)
  await expect(page.getByTestId('fallback-btn')).toBeVisible()
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('BODY')
})

test('case 13: clearing returnFocusFallback to null then unmounting before deferred restore does not focus stale fallback (#1472)', async ({
  page,
}) => {
  await page.goto('/e2e-component/dialog.html')

  const removableOpener = page.getByTestId('removable-opener-btn')
  await removableOpener.focus()
  await removableOpener.click()
  await expect(page.locator('dialog:modal')).toHaveCount(1)
  await expect(page.getByTestId('primary-input')).toBeFocused()

  await page.evaluate(() => {
    ;(window as unknown as DialogTestWindow).__removeOpenerCloseClearFallbackAndUnmountPrimary()
  })

  await expect(page.locator('dialog:modal')).toHaveCount(0)
  await expect(removableOpener).toHaveCount(0)
  await expect(page.getByTestId('fallback-btn')).toBeVisible()
  await page.evaluate(() => new Promise((r) => requestAnimationFrame(r)))
  await expect.poll(() => page.evaluate(getActiveTestIdOrTag)).toBe('BODY')
})
