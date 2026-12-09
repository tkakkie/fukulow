import { expect, test } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

test('one-click Message link copy succeeds under clipboard-write=(self) without opening the fallback dialog', async ({ context, page }) => {
  await context.grantPermissions(['clipboard-write', 'clipboard-read'])
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `リンク1552-${crypto.randomUUID()}`)
  const topicName = `コピー-${crypto.randomUUID().slice(0, 8)}`

  const sendRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
    data: {
      client_message_id: crypto.randomUUID(),
      body: 'ワンクリックコピーのメッセージ',
      topic_name: topicName,
    },
  }))
  expect(sendRes.status()).toBe(201)
  const msg = await secretSafe(() => sendRes.json()) as components['schemas']['Message']

  await page.goto(`/o/${org}/c/${channel.id}/t/${msg.topic_id}`)
  const row = page.locator('article.ui-message-row', { hasText: 'ワンクリックコピーのメッセージ' })
  await expect(row).toBeVisible()

  // Permissions-Policy allows clipboard-write=(self) but keeps clipboard-read=(),
  // so verify the real writeText path via the status announcement and absence of the fallback dialog.
  await row.getByRole('button', { name: 'リンクをコピー', exact: true }).click()
  await expect(page.getByRole('status')).toHaveText('リンクをコピーしました')
  await expect(page.getByRole('dialog', { name: 'メッセージへのリンク' })).toHaveCount(0)

  // Opening the canonical Message link lands on the Message with highlight.
  await page.goto(`/o/${org}/c/${channel.id}?m=${msg.id}&s=${msg.created_seq}`)
  const targetRow = page.locator('article.ui-message-row', { hasText: 'ワンクリックコピーのメッセージ' })
  await expect(targetRow).toBeVisible()
  await expect(targetRow).toHaveAttribute('aria-current', 'true')
})

test('copying a Topic Message link, moving the chain, and opening the link lands in the new Topic with highlight', async ({ page }) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `リンク1552-${crypto.randomUUID()}`)
  const sourceTopic = `移動元-${crypto.randomUUID().slice(0, 8)}`
  const destTopic = `移動先-${crypto.randomUUID().slice(0, 8)}`

  // Post a Message in sourceTopic via API.
  const sendRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
    data: {
      client_message_id: crypto.randomUUID(),
      body: '移動前トピックのメッセージ',
      topic_name: sourceTopic,
    },
  }))
  expect(sendRes.status()).toBe(201)
  const msg = await secretSafe(() => sendRes.json()) as components['schemas']['Message']

  // Force the fallback dialog by stubbing navigator.clipboard.writeText to reject (Permissions-Policy now allows clipboard-write=(self)).
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: () => Promise.reject(new DOMException('Clipboard write rejected', 'NotAllowedError')),
      },
    })
  })

  // Open the Topic view and copy the Message link via the fallback dialog.
  await page.goto(`/o/${org}/c/${channel.id}/t/${msg.topic_id}`)
  const row = page.locator('article.ui-message-row', { hasText: '移動前トピックのメッセージ' })
  await expect(row).toBeVisible()
  await row.getByRole('button', { name: 'リンクをコピー', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: 'メッセージへのリンク' })
  await expect(dialog).toBeVisible()
  const urlInput = dialog.getByLabel('メッセージへのリンク', { exact: true })
  await expect(urlInput).toHaveAttribute('readonly', '')
  const copiedUrl = await urlInput.inputValue()
  expect(copiedUrl).toContain(`/o/${org}/c/${channel.id}?m=${msg.id}&s=${msg.created_seq}`)
  await dialog.getByRole('button', { name: '閉じる', exact: true }).click()
  await expect(dialog).toBeHidden()

  // Move the chain to destTopic.
  const moveRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages/${msg.id}/move`, {
    data: {
      operation_id: crypto.randomUUID(),
      expected_version: msg.version,
      topic_name: destTopic,
    },
  }))
  expect(moveRes.ok()).toBe(true)

  // Open the copied link and verify it lands in destTopic and highlights the row with aria-current="true".
  await page.goto(copiedUrl)
  await expect(page.getByRole('heading', { name: destTopic, exact: true })).toBeVisible()
  const movedRow = page.locator('article.ui-message-row', { hasText: '移動前トピックのメッセージ' })
  await expect(movedRow).toBeVisible()
  await expect(movedRow).toHaveAttribute('aria-current', 'true')
})

test('private-Channel non-member and Guest without grant see channel unavailable when opening a Message link', async ({ page, browser }) => {
  const org = await signInOwner(page.request)
  const base = `/api/v1/orgs/${org}`

  // Create a private Channel and a public Channel, each with one Message.
  const privateRes = await secretSafe(() => page.request.post(`${base}/channels`, {
    data: { name: `非公開1552-${crypto.randomUUID()}`, visibility: 'private' },
  }))
  expect(privateRes.status()).toBe(201)
  const privateChannel = await secretSafe(() => privateRes.json()) as components['schemas']['Channel']

  const publicChannel = await createChannel(page.request, org, `公開1552-${crypto.randomUUID()}`)

  const privMsgRes = await secretSafe(() => page.request.post(`${base}/channels/${privateChannel.id}/messages`, {
    data: { client_message_id: crypto.randomUUID(), body: '非公開の秘密メッセージ' },
  }))
  expect(privMsgRes.status()).toBe(201)
  const privMsg = await secretSafe(() => privMsgRes.json()) as components['schemas']['Message']

  const pubMsgRes = await secretSafe(() => page.request.post(`${base}/channels/${publicChannel.id}/messages`, {
    data: { client_message_id: crypto.randomUUID(), body: '公開チャンネルのメッセージ' },
  }))
  expect(pubMsgRes.status()).toBe(201)
  const pubMsg = await secretSafe(() => pubMsgRes.json()) as components['schemas']['Message']

  // Invite a regular Member (not added to the private Channel) and a Guest (no grant on public Channel).
  const memberEmail = `member1552-${crypto.randomUUID()}@example.invalid`
  const memberInviteRes = await secretSafe(() => page.request.post(`${base}/invites`, { data: { email: memberEmail, role: 'member' } }))
  expect(memberInviteRes.ok()).toBe(true)
  const memberInvite = await secretSafe(() => memberInviteRes.json()) as components['schemas']['InviteResponse']

  const guestEmail = `guest1552-${crypto.randomUUID()}@example.invalid`
  const guestInviteRes = await secretSafe(() => page.request.post(`${base}/invites`, { data: { email: guestEmail, role: 'guest' } }))
  expect(guestInviteRes.ok()).toBe(true)
  const guestInvite = await secretSafe(() => guestInviteRes.json()) as components['schemas']['InviteResponse']

  const memberContext = await browser.newContext()
  const guestContext = await browser.newContext()
  try {
    const memberAccept = await secretSafe(() => memberContext.request.post(`${base}/invites/accept`, {
      data: { token: memberInvite.token, email: memberEmail, name: '非メンバー', password: 'Member test password 1552' },
    }))
    expect(memberAccept.ok()).toBe(true)

    const memberPage = await memberContext.newPage()
    await memberPage.goto('/')
    await memberPage.getByLabel('メールアドレス', { exact: true }).fill(memberEmail)
    await memberPage.getByLabel('パスワード', { exact: true }).fill('Member test password 1552')
    await memberPage.getByRole('button', { name: 'ログイン', exact: true }).click()
    await expect(memberPage.getByText('非メンバー')).toBeVisible()

    await memberPage.goto(`/o/${org}/c/${privateChannel.id}?m=${privMsg.id}&s=${privMsg.created_seq}`)
    await expect(memberPage.getByText('このチャンネルは利用できません')).toBeVisible()
    await expect(memberPage.getByText('非公開の秘密メッセージ')).toHaveCount(0)

    const guestAccept = await secretSafe(() => guestContext.request.post(`${base}/invites/accept`, {
      data: { token: guestInvite.token, email: guestEmail, name: '未付与ゲスト', password: 'Guest test password 1552' },
    }))
    expect(guestAccept.ok()).toBe(true)

    const guestPage = await guestContext.newPage()
    await guestPage.goto('/')
    await guestPage.getByLabel('メールアドレス', { exact: true }).fill(guestEmail)
    await guestPage.getByLabel('パスワード', { exact: true }).fill('Guest test password 1552')
    await guestPage.getByRole('button', { name: 'ログイン', exact: true }).click()
    await expect(guestPage.getByText('未付与ゲスト')).toBeVisible()

    await guestPage.goto(`/o/${org}/c/${publicChannel.id}?m=${pubMsg.id}&s=${pubMsg.created_seq}`)
    await expect(guestPage.getByText('このチャンネルは利用できません')).toBeVisible()
    await expect(guestPage.getByText('公開チャンネルのメッセージ')).toHaveCount(0)
  } finally {
    await memberContext.close()
    await guestContext.close()
  }
})
