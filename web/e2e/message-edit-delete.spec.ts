import { expect, test } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

type Message = components['schemas']['Message']

test('Edit and Delete writes stay off across Timeline, Topic, and Reply panel with zero requests while edited/deleted states display (#287)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `edit-delete-${Date.now()}`)
  const channelApi = `/api/v1/orgs/${org}/channels/${channel.id}`

  const sendMessage = async (data: components['schemas']['SendMessageRequest']): Promise<Message> => {
    const res = await secretSafe(() => page.request.post(`${channelApi}/messages`, { data }))
    expect(res.status()).toBe(201)
    return (await secretSafe(() => res.json())) as Message
  }

  const replyRoot = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'EditDelete reply root',
  })
  const replyChild = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'EditDelete reply child',
    reply_to: replyRoot.id,
  })
  const soloRoot = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'EditDelete solo root',
  })
  const topicMessage = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'EditDelete topic message',
    topic_name: '編集削除確認',
  })
  const mainMessage = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'EditDelete main message',
  })

  const mutationPosts: string[] = []
  page.on('request', (req) => {
    const path = new URL(req.url()).pathname
    if (req.method() === 'POST' && (path.endsWith('/edit') || path.endsWith('/delete'))) {
      mutationPosts.push(req.url())
    }
  })

  // 1. Live server without interception: writes are OFF in Timeline, Reply panel, and Topic view
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

  const mainRow = page.locator('#main-content .ui-message-row', { hasText: 'EditDelete main message' })
  await expect(mainRow).toBeVisible()
  await expect(page.getByRole('button', { name: '編集', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '削除', exact: true })).toHaveCount(0)

  // Focus row and press E / Delete: must not open inline edit or delete dialog
  const composer = page.locator('#main-content').getByRole('textbox', { name: 'メッセージ', exact: true })
  await composer.focus()
  await page.keyboard.press('ArrowUp')
  await expect(mainRow).toBeFocused()
  await page.keyboard.press('e')
  await page.keyboard.press('Delete')
  await expect(page.locator('textarea[name="edit-body"]')).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'メッセージを削除' })).toHaveCount(0)

  // Open Reply panel and verify no controls or keys
  const replyRootRow = page.locator('#main-content .ui-message-row', { hasText: 'EditDelete reply root' })
  await replyRootRow.getByRole('button', { name: '返信 1件›' }).click()
  const replyPanel = page.locator('#panel-content')
  const replyRow = replyPanel.locator('.ui-message-row', { hasText: 'EditDelete reply child' })
  await expect(replyRow).toBeVisible()
  await expect(replyPanel.getByRole('button', { name: '編集', exact: true })).toHaveCount(0)
  await expect(replyPanel.getByRole('button', { name: '削除', exact: true })).toHaveCount(0)
  await replyRow.focus()
  await page.keyboard.press('e')
  await page.keyboard.press('Delete')
  await expect(page.locator('textarea[name="edit-body"]')).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'メッセージを削除' })).toHaveCount(0)

  // Open Topic view and verify no controls or keys
  await page.locator('#main-content button[data-topic-id]').click()
  const topicRow = page.locator('#main-content .ui-message-row', { hasText: 'EditDelete topic message' })
  await expect(topicRow).toBeVisible()
  await expect(page.getByRole('button', { name: '編集', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '削除', exact: true })).toHaveCount(0)
  await topicRow.focus()
  await page.keyboard.press('e')
  await page.keyboard.press('Delete')
  await expect(page.locator('textarea[name="edit-body"]')).toHaveCount(0)
  await expect(page.getByRole('dialog', { name: 'メッセージを削除' })).toHaveCount(0)

  // 2. Route-augmented real envelopes: display (編集済み), deleted root placeholder, and anchor recovery
  const editedIds = new Set([mainMessage.id, topicMessage.id, replyChild.id])
  const deletedInChainIds = new Set([replyRoot.id, soloRoot.id])

  const markEdited = (msg: Message) => {
    if (!editedIds.has(msg.id) || msg.deleted) return
    msg.edited_at = '2026-01-02T00:00:00Z'
    msg.version = Math.max(msg.version, msg.created_seq) + 1
  }

  const markChainState = (msg: Message) => {
    if (deletedInChainIds.has(msg.id)) {
      msg.deleted = true
      delete msg.body
      delete msg.mentions
      delete msg.edited_at
      msg.version = Math.max(msg.version, msg.created_seq) + 1
      return
    }
    markEdited(msg)
  }

  await page.route(
    (url) => url.pathname === `/api/v1/orgs/${org}/initial-timeline` && url.searchParams.get('channel_id') === channel.id,
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['InitialTimelineResponse']
      if (body.timeline) {
        for (const item of body.timeline.page.items) {
          if (item.kind === 'message') markEdited(item.message)
        }
      }
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(
    (url) => url.pathname === `${channelApi}/timeline`,
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['TimelineProjection']
      for (const item of body.items) {
        if (item.kind === 'message') markEdited(item.message)
      }
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(
    (url) => url.pathname === `${channelApi}/messages`,
    async (route) => {
      if (route.request().method() !== 'GET') {
        await route.continue()
        return
      }
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['MessagePage']
      for (const msg of body.messages) markEdited(msg)
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(
    (url) => url.pathname.startsWith(`${channelApi}/topics/`) && url.pathname.endsWith('/messages'),
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['MessagePage']
      for (const msg of body.messages) markEdited(msg)
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(
    (url) => url.pathname.startsWith(`${channelApi}/messages/`) && url.pathname.endsWith('/chain'),
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['ReplyChainPage']
      for (const msg of body.messages) markChainState(msg)
      await route.fulfill({ response, json: body })
    },
  )

  // Main timeline shows (編集済み)
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
  await expect(mainRow).toContainText('(編集済み)')
  await expect(page.getByRole('button', { name: '編集', exact: true })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '削除', exact: true })).toHaveCount(0)

  // Reply panel on deleted root with live child: placeholder without metadata/actions + recovered composer + (編集済み)
  await page.goto(`/o/${org}/c/${channel.id}?panel=reply:${replyRoot.id}`)
  const deletedPlaceholder = replyPanel.locator('.ui-message-row--deleted')
  await expect(deletedPlaceholder).toBeVisible()
  await expect(deletedPlaceholder).toContainText('このメッセージは削除されました')
  await expect(deletedPlaceholder.locator('button')).toHaveCount(0)
  await expect(deletedPlaceholder.locator('time')).toHaveCount(0)
  await expect(replyRow).toContainText('(編集済み)')
  const replyComposer = replyPanel.getByRole('textbox', { name: 'メッセージ', exact: true })
  await expect(replyComposer).toBeEnabled()

  // Reply panel on deleted solo root (no live Messages): composer disabled with reason
  await page.goto(`/o/${org}/c/${channel.id}?panel=reply:${soloRoot.id}`)
  await expect(replyPanel.locator('.ui-message-row--deleted')).toContainText('このメッセージは削除されました')
  await expect(replyPanel).toContainText('返信できるメッセージがありません。')
  await expect(replyComposer).toBeDisabled()

  // Topic view shows (編集済み)
  await page.goto(`/o/${org}/c/${channel.id}`)
  await page.locator('#main-content button[data-topic-id]').click()
  await expect(topicRow).toContainText('(編集済み)')

  expect(mutationPosts).toEqual([])
})
