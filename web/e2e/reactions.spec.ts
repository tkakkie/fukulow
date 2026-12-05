import { expect, test } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

test('Reaction read-only UI hides all write controls and renders chips, own highlight, reactor list, and keyboard flow (#629)', async ({ page, request }) => {
  const org = await signInOwner(request)
  const channel = await createChannel(request, org, `reactions-${Date.now()}`)

  const sendRes = await secretSafe(() =>
    request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
      data: { client_message_id: crypto.randomUUID(), body: 'Reaction target message' },
    }),
  )
  expect(sendRes.status()).toBe(201)
  const message = (await secretSafe(() => sendRes.json())) as components['schemas']['Message']

  // 1. Live server without interception: verify no write controls exist anywhere
  await page.goto(`/o/${org}/c/${channel.id}`)
  const row = page.locator('.ui-message-row', { hasText: 'Reaction target message' })
  await expect(row).toBeVisible()
  await expect(page.getByRole('button', { name: 'リアクションを追加' })).toHaveCount(0)
  await expect(page.locator('.ui-reaction-chip--toggle')).toHaveCount(0)

  // 2. Read-side UI with route-augmented reaction counts (server writes stay disabled in PR 6)
  await page.route(`**/api/v1/orgs/${org}/channels/${channel.id}/timeline*`, async (route) => {
    const response = await route.fetch()
    const body = (await response.json()) as components['schemas']['TimelinePage']
    for (const item of body.items) {
      if (item.kind === 'message' && item.message.id === message.id) {
        item.message.reactions_version = 5
        item.message.reactions = [
          { emoji: '👍', count: 2 },
          { emoji: '🎉', count: 1 },
        ]
        item.message.my_reactions = ['👍']
      }
    }
    await route.fulfill({ response, json: body })
  })

  await page.route(`**/api/v1/orgs/${org}/channels/${channel.id}/messages/${message.id}/reactions/*/members*`, async (route) => {
    const url = new URL(route.request().url())
    const cursor = url.searchParams.get('cursor')
    const payload: components['schemas']['ReactorPage'] = cursor
      ? {
          members: [{ id: '00000000-0000-4000-8000-000000000002', name: '佐藤 健', deactivated: true }],
          next_cursor: null,
        }
      : {
          members: [{ id: '00000000-0000-4000-8000-000000000001', name: 'Alice', deactivated: false }],
          next_cursor: '00000000-0000-4000-8000-000000000001',
        }
    await route.fulfill({ status: 200, json: payload })
  })

  await page.reload()
  await expect(row).toBeVisible()

  // Chips rendered with counts and own highlight; still no write controls
  const thumbsChip = row.getByRole('button', { name: 'いいね 2件（リアクション済み）、リアクションしたメンバーを表示' })
  const partyChip = row.getByRole('button', { name: 'お祝い 1件、リアクションしたメンバーを表示' })
  await expect(thumbsChip).toBeVisible()
  await expect(thumbsChip).toHaveAttribute('aria-current', 'true')
  await expect(partyChip).toBeVisible()
  await expect(partyChip).not.toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('button', { name: 'リアクションを追加' })).toHaveCount(0)
  await expect(row.locator('[aria-pressed]')).toHaveCount(0)

  // Keyboard navigation: focus row via ArrowUp from empty composer, Tab to chip, Enter to open reactor list
  const composer = page.locator('main textarea').first()
  await composer.focus()
  await page.keyboard.press('ArrowUp')
  await expect(row).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(thumbsChip).toBeFocused()
  await page.keyboard.press('Enter')

  const dialog = page.getByRole('dialog', { name: '👍 いいね のリアクション' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByText('Alice')).toBeVisible()

  await dialog.getByRole('button', { name: 'さらに読み込む' }).click()
  await expect(dialog.getByText('佐藤 健（無効）')).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'さらに読み込む' })).toHaveCount(0)

  // Esc closes dialog and restores focus to the chip
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(thumbsChip).toBeFocused()
})
