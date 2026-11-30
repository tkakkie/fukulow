import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

type Message = components['schemas']['Message']
type SendMessageRequest = components['schemas']['SendMessageRequest']

const mainComposer = (page: Page) =>
  page.locator('#main-content').getByRole('textbox', { name: 'メッセージ', exact: true })

async function postMessage(
  request: APIRequestContext,
  orgId: string,
  channelId: string,
  body: Omit<SendMessageRequest, 'client_message_id'>,
): Promise<Message> {
  const data: SendMessageRequest = {
    client_message_id: crypto.randomUUID(),
    ...body,
  }
  const res = await secretSafe(() =>
    request.post(`/api/v1/orgs/${orgId}/channels/${channelId}/messages`, { data }),
  )
  expect(res.status()).toBe(201)
  return (await secretSafe(() => res.json())) as Message
}

test('command palette (⌘K/Ctrl+K), shortcut list (⌘//Ctrl+/), Alt+↑/↓ and §2 destination focus (#215)', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const org = await signInOwner(page.request)
  const suffix = crypto.randomUUID().slice(0, 8)
  const chA = await createChannel(page.request, org, `alpha-${suffix}`)
  const chB = await createChannel(page.request, org, `beta-${suffix}`)

  await postMessage(page.request, org, chA.id, {
    body: 'トピック本文',
    topic_name: `リリース準備-${suffix}`,
  })

  // Track any server Search API call: the command palette must never call server Search.
  let serverSearchRequests = 0
  page.on('request', (req) => {
    if (req.url().includes('/search')) serverSearchRequests++
  })

  await page.goto(`/o/${org}/c/${chA.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
  await expect(page.locator('#main-content h1')).toHaveText(chA.name)

  const railPaletteBtn = page.getByRole('button', { name: /^コマンドパレットを開く\((?:⌘K|Ctrl\+K)\)$/ })
  const headerSearch = page.locator('#main-content').getByRole('searchbox', { name: 'メッセージを検索', exact: true })
  const composer = mainComposer(page)

  // 1. Open palette from rail button, navigate with ArrowDown/Up, trap Tab, close with Esc and restore focus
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

  await expect(listbox.getByRole('group', { name: 'チャンネル', exact: true })).toBeVisible()
  await expect(listbox.getByRole('group', { name: 'トピック', exact: true })).toBeVisible()
  await expect(listbox.getByRole('group', { name: '操作', exact: true })).toBeVisible()

  const firstOption = listbox.getByRole('option').first()
  const secondOption = listbox.getByRole('option').nth(1)
  const firstId = await firstOption.getAttribute('id')
  const secondId = await secondOption.getAttribute('id')
  expect(firstId).toBeTruthy()
  expect(secondId).toBeTruthy()
  await expect(combobox).toHaveAttribute('aria-activedescendant', firstId!)

  await page.keyboard.press('ArrowDown')
  await expect(combobox).toHaveAttribute('aria-activedescendant', secondId!)
  await page.keyboard.press('ArrowUp')
  await expect(combobox).toHaveAttribute('aria-activedescendant', firstId!)

  // Focus trap inside modal dialog
  await page.keyboard.press('Tab')
  await expect(closeBtn).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(combobox).toBeFocused()

  // Esc closes and restores focus to invoker
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(railPaletteBtn).toBeFocused()

  // 2. Open palette with ⌘K / Ctrl+K from inside a non-empty Composer; Esc restores focus to Composer
  await composer.fill('入力中のテキスト')
  await composer.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await expect(dialog).toBeVisible()
  await expect(combobox).toBeFocused()
  await expect(headerSearch).not.toBeFocused()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(composer).toBeFocused()

  // 3. Choose Channel B from palette: navigates and applies §2 destination focus rule (Composer)
  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await combobox.fill(chB.name)
  await expect(listbox.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')

  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/o/${org}/c/${chB.id}$`))
  await expect(page.locator('#main-content h1')).toHaveText(chB.name)
  await expect(mainComposer(page)).toBeFocused()

  // 4. Switch back to Channel A via palette, then open its Topic via palette (§2 focus -> Composer)
  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await combobox.fill(chA.name)
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(new RegExp(`/o/${org}/c/${chA.id}$`))
  await expect(mainComposer(page)).toBeFocused()
  // Palette searches already-loaded Topics (docs/ui.md §9); wait for Channel A's Topic to load before opening it.
  await expect(page.locator('#channel-content').getByText(`リリース準備-${suffix}`)).toBeVisible()

  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+k')
  await combobox.fill(`リリース準備-${suffix}`)
  await expect(listbox.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Enter')

  await expect(dialog).toHaveCount(0)
  await expect(page).toHaveURL(new RegExp(`/o/${org}/c/${chA.id}/t/`))
  await expect(mainComposer(page)).toBeFocused()

  // 5. Shortcut list (⌘/ / Ctrl+/) opens and closes with Esc restoring focus
  await railPaletteBtn.focus()
  await page.keyboard.press('ControlOrMeta+/')
  const shortcutDialog = page.getByRole('dialog', { name: 'キーボードショートカット', exact: true })
  await expect(shortcutDialog).toBeVisible()
  await expect(shortcutDialog).toHaveAttribute('aria-modal', 'true')
  await page.keyboard.press('Escape')
  await expect(shortcutDialog).toHaveCount(0)
  await expect(railPaletteBtn).toBeFocused()

  // Palette must never have called server Search
  expect(serverSearchRequests).toBe(0)
})
