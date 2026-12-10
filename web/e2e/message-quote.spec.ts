import { expect, test } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

test('quoting a Message preserves draft, neutralizes Mention tokens, renders blockquote + link on send, and hides 引用 when archived', async ({ page }) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `引用1553-${crypto.randomUUID()}`)

  // Look up the owner member ID so we can include a real accepted Mention token in the source Message.
  const orgRes = await secretSafe(() => page.request.get(`/api/v1/orgs/${org}/me`))
  expect(orgRes.ok()).toBe(true)
  const orgData = await secretSafe(() => orgRes.json()) as components['schemas']['Identity']
  const ownerId = orgData.member.id
  const ownerName = orgData.member.name

  const sendRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
    data: {
      client_message_id: crypto.randomUUID(),
      body: `確認お願いします @{member:${ownerId}}\n> 元の引用行`,
    },
  }))
  expect(sendRes.status()).toBe(201)
  const sourceMsg = await secretSafe(() => sendRes.json()) as components['schemas']['Message']

  await page.goto(`/o/${org}/c/${channel.id}`)
  const sourceRow = page.locator(`#main-content [data-message-id="${sourceMsg.id}"] article.ui-message-row`)
  await expect(sourceRow).toBeVisible()

  // Type an existing draft and place caret at the end so quoting inserts without replacing.
  const composer = page.locator('#main-content textarea[name="body"]')
  await composer.fill('前置き\n')
  await composer.evaluate((el) => {
    const ta = el as HTMLTextAreaElement
    ta.setSelectionRange(ta.value.length, ta.value.length)
  })

  // Click 引用 on the confirmed row.
  await sourceRow.getByRole('button', { name: '引用', exact: true }).click()
  await expect(composer).toBeFocused()
  const draft = await composer.inputValue()
  expect(draft).toContain(`前置き\n> 確認お願いします @${ownerName}\n> > 元の引用行\n`)
  expect(draft).toContain(`/o/${org}/c/${channel.id}?m=${sourceMsg.id}&s=${sourceMsg.created_seq}\n\n`)
  expect(draft).not.toContain('@{member:')

  // Append reply text and send: rendered Message has a blockquote, an in-app link, and no Mention highlight.
  await page.keyboard.type('了解しました')
  await page.keyboard.press('Enter')

  const quotedRow = page.locator('article.ui-message-row', { hasText: '了解しました' })
  await expect(quotedRow).toBeVisible()
  await expect(quotedRow.locator('blockquote')).toContainText(`確認お願いします @${ownerName}`)
  await expect(quotedRow.locator('blockquote')).toContainText('> 元の引用行')
  await expect(quotedRow).not.toHaveClass(/ui-message-row--mentioned/)

  const link = quotedRow.locator('a.ui-message-body__link')
  await expect(link).toHaveAttribute('href', new RegExp(`/o/${org}/c/${channel.id}\\?m=${sourceMsg.id}&s=${sourceMsg.created_seq}$`))
  await link.click()
  await expect(sourceRow).toHaveAttribute('aria-current', 'true')

  // Q shortcut on the focused row quotes again into the Composer.
  await sourceRow.focus()
  await page.keyboard.press('q')
  await expect(composer).toBeFocused()
  await expect(composer).toHaveValue(new RegExp(`^> 確認お願いします @${ownerName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))

  // Archiving the Channel disables the Composer and hides 引用 on confirmed rows.
  const archiveRes = await secretSafe(() => page.request.patch(`/api/v1/orgs/${org}/channels/${channel.id}`, { data: { archived: true } }))
  expect(archiveRes.ok()).toBe(true)
  await expect(composer).toBeDisabled()
  await expect(sourceRow.getByRole('button', { name: '引用', exact: true })).toHaveCount(0)
})
