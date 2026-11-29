import { expect, test } from '@playwright/test'

test('command palette: open, combobox/listbox navigation, focus trap, IME guard, Esc restoration, and §2 destination focus (#215)', async ({
  page,
}) => {
  await page.goto('/e2e-component/command-palette.html')

  const harness = page.locator('.harness')
  const railPaletteBtn = page.getByRole('button', { name: /^コマンドパレットを開く\((?:⌘K|Ctrl\+K)\)$/ })
  const headerSearch = page.getByRole('searchbox', { name: 'メッセージを検索', exact: true })
  const composer = page.getByRole('textbox', { name: 'メッセージ', exact: true })

  await expect(railPaletteBtn).toBeVisible()
  await expect(headerSearch).toBeVisible()

  // 1. Open from the rail button; verify modal dialog, combobox, listbox groups, shortcut hints, focus trap and Esc restoration
  await railPaletteBtn.focus()
  await expect(railPaletteBtn).toBeFocused()
  await railPaletteBtn.click()

  const dialog = page.getByRole('dialog', { name: 'コマンドパレット', exact: true })
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveAttribute('aria-modal', 'true')

  const combobox = dialog.getByRole('combobox', { name: 'チャンネル・トピック・操作を検索', exact: true })
  const closeBtn = dialog.getByRole('button', { name: '閉じる(Esc)', exact: true })
  const listbox = dialog.getByRole('listbox', { name: 'コマンドパレットの結果', exact: true })
  await expect(combobox).toBeFocused()
  await expect(headerSearch).not.toBeFocused()
  await expect(listbox).toBeVisible()

  // Grouped as チャンネル / トピック / 操作
  await expect(listbox.getByRole('group', { name: 'チャンネル', exact: true })).toBeVisible()
  await expect(listbox.getByRole('group', { name: 'トピック', exact: true })).toBeVisible()
  await expect(listbox.getByRole('group', { name: '操作', exact: true })).toBeVisible()

  // Initial active option reflected by aria-activedescendant and aria-selected
  const firstOption = listbox.getByRole('option').first()
  const firstId = await firstOption.getAttribute('id')
  expect(firstId).toBeTruthy()
  await expect(combobox).toHaveAttribute('aria-activedescendant', firstId!)
  await expect(firstOption).toHaveAttribute('aria-selected', 'true')

  // ArrowDown moves active descendant to second option
  await page.keyboard.press('ArrowDown')
  const secondOption = listbox.getByRole('option').nth(1)
  const secondId = await secondOption.getAttribute('id')
  expect(secondId).toBeTruthy()
  await expect(combobox).toHaveAttribute('aria-activedescendant', secondId!)
  await expect(secondOption).toHaveAttribute('aria-selected', 'true')
  await expect(firstOption).toHaveAttribute('aria-selected', 'false')

  // ArrowUp returns to first option
  await page.keyboard.press('ArrowUp')
  await expect(combobox).toHaveAttribute('aria-activedescendant', firstId!)

  // Focus trap: Tab cycles combobox -> closeBtn -> combobox; Shift+Tab cycles backward
  await page.keyboard.press('Tab')
  await expect(closeBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(combobox).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(closeBtn).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(combobox).toBeFocused()

  // IME guard: Escape / Enter while composing (isComposing or keyCode 229) must not close or select
  await combobox.evaluate((el) => {
    for (const init of [
      { key: 'Escape', isComposing: true },
      { key: 'Escape', keyCode: 229 },
      { key: 'Enter', isComposing: true },
      { key: 'Enter', keyCode: 229 },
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
  await expect(dialog).toBeVisible()

  // Esc closes palette and restores focus to the rail button invoker
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(railPaletteBtn).toBeFocused()

  // 2. Open with ⌘K / Ctrl+K from inside a non-empty text field (Composer)
  await composer.fill('下書きテキスト')
  await composer.focus()
  await expect(composer).toBeFocused()

  // Alt+ArrowDown must NOT navigate while Composer has text
  await page.keyboard.press('Alt+ArrowDown')
  await expect(harness).toHaveAttribute('data-channel', 'c1')
  await expect(harness).toHaveAttribute('data-topic', '')

  // ⌘K / Ctrl+K DOES open the palette even from a non-empty Composer
  await page.keyboard.press('ControlOrMeta+k')
  await expect(dialog).toBeVisible()
  await expect(combobox).toBeFocused()
  await expect(headerSearch).not.toBeFocused()

  // Esc restores focus to the Composer
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(composer).toBeFocused()

  // 3. Choosing a Channel from the palette applies the §2 destination focus rule (focus moves to Composer, not invoker)
  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(dialog).toBeVisible()
  await combobox.fill('design')
  await expect(listbox.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')

  await expect(dialog).toHaveCount(0)
  await expect(harness).toHaveAttribute('data-channel', 'c2')
  await expect(composer).toBeFocused()

  // 4. Choosing a Topic from the palette also applies §2 destination focus rule (Composer)
  await composer.fill('')
  await page.keyboard.press('Alt+ArrowUp')
  await expect(harness).toHaveAttribute('data-channel', 'c1')

  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await combobox.fill('リリース')
  await expect(listbox.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')

  await expect(dialog).toHaveCount(0)
  await expect(harness).toHaveAttribute('data-topic', 't1')
  await expect(composer).toBeFocused()

  // 5. ⌘/ / Ctrl+/ opens the shortcut list dialog and Esc closes it restoring focus
  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+/')
  const shortcutDialog = page.getByRole('dialog', { name: 'キーボードショートカット', exact: true })
  await expect(shortcutDialog).toBeVisible()
  await expect(shortcutDialog).toHaveAttribute('aria-modal', 'true')
  await page.keyboard.press('Escape')
  await expect(shortcutDialog).toHaveCount(0)
  await expect(railPaletteBtn).toBeFocused()

  // 6. Panel open button label regex matches both macOS (⌘.) and non-macOS (Ctrl+.)
  const openPanelBtn = page.getByRole('button', { name: /^パネルを開く\((?:⌘\.|Ctrl\+\.)\)$/ })
  await expect(openPanelBtn).toBeVisible()

  // 7. Clicking rail palette button while Composer holds focus restores focus to the rail button on Esc
  await composer.focus()
  await expect(composer).toBeFocused()
  await railPaletteBtn.evaluate((el) => (el as HTMLElement).click())
  await expect(dialog).toBeVisible()
  await expect(combobox).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(railPaletteBtn).toBeFocused()

  // 8. Live Channel insertion above the highlighted row keeps active option by ID so Enter opens the same Channel
  await railPaletteBtn.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('ArrowDown')
  const highlightedDesign = listbox.getByRole('option', { name: /# design/ })
  await expect(highlightedDesign).toHaveAttribute('aria-selected', 'true')
  await page.evaluate(() => {
    ;(window as unknown as { __prependChannel: (id: string, name: string) => void }).__prependChannel('c0', 'announcements')
  })
  await expect(listbox.getByRole('option', { name: /# announcements/ })).toBeVisible()
  await expect(highlightedDesign).toHaveAttribute('aria-selected', 'true')
  await page.keyboard.press('Enter')
  await expect(dialog).toHaveCount(0)
  await expect(harness).toHaveAttribute('data-channel', 'c2')
  await expect(composer).toBeFocused()

  // 9. Short viewport height: ShortcutListDialog scrollable region is a named tab stop scrollable via keyboard
  await page.setViewportSize({ width: 640, height: 320 })
  await page.keyboard.press('ControlOrMeta+/')
  await expect(shortcutDialog).toBeVisible()
  const scrollRegion = shortcutDialog.getByRole('region', { name: 'キーボードショートカット一覧', exact: true })
  const shortcutCloseBtn = shortcutDialog.getByRole('button', { name: '閉じる', exact: true })
  await expect(scrollRegion).toBeFocused()
  const overflow = await scrollRegion.evaluate((el) => el.scrollHeight > el.clientHeight)
  expect(overflow).toBe(true)
  await page.keyboard.press('PageDown')
  await expect.poll(() => scrollRegion.evaluate((el) => el.scrollTop)).toBeGreaterThan(0)
  await page.keyboard.press('Tab')
  await expect(shortcutCloseBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(scrollRegion).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(shortcutDialog).toHaveCount(0)
})
