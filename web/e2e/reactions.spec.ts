import { expect, test } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

type Message = components['schemas']['Message']
type DisplayIdentity = components['schemas']['DisplayIdentity']

const REACTOR_PAGE_SIZE = 50

function makeMemberId(index: number): string {
  return `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
}

function buildFirstReactorPage(): components['schemas']['ReactorPage'] {
  const members: DisplayIdentity[] = Array.from({ length: REACTOR_PAGE_SIZE }, (_, idx) => ({
    id: makeMemberId(idx + 1),
    name: idx === 0 ? 'Alice' : `メンバー ${idx + 1}`,
    deactivated: false,
  }))
  return {
    members,
    next_cursor: makeMemberId(REACTOR_PAGE_SIZE),
  }
}

function buildSecondReactorPage(): components['schemas']['ReactorPage'] {
  return {
    members: [{ id: makeMemberId(REACTOR_PAGE_SIZE + 1), name: '佐藤 健', deactivated: true }],
    next_cursor: null,
  }
}

test('Reaction read-only UI hides all write controls across Main, Topic, and Reply views with zero Reaction POSTs (#629)', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 })
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `reactions-${Date.now()}`)
  const channelApi = `/api/v1/orgs/${org}/channels/${channel.id}`

  const sendMessage = async (data: components['schemas']['SendMessageRequest']): Promise<Message> => {
    const res = await secretSafe(() => page.request.post(`${channelApi}/messages`, { data }))
    expect(res.status()).toBe(201)
    return (await secretSafe(() => res.json())) as Message
  }

  const replyRoot = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'Reaction reply root',
  })
  const replyMessage = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'Reaction reply message',
    reply_to: replyRoot.id,
  })
  const topicMessage = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'Reaction topic message',
    topic_name: 'リアクション確認',
  })
  const mainMessage = await sendMessage({
    client_message_id: crypto.randomUUID(),
    body: 'Reaction target message',
  })

  const targetIds = new Set([mainMessage.id, replyMessage.id, topicMessage.id])
  const reactionPosts: string[] = []
  page.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/reactions')) {
      reactionPosts.push(req.url())
    }
  })

  // 1. Live server without interception: verify no write controls exist anywhere
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
  const mainRow = page.locator('#main-content .ui-message-row', { hasText: 'Reaction target message' })
  await expect(mainRow).toBeVisible()
  await expect(page.getByRole('button', { name: 'リアクションを追加' })).toHaveCount(0)
  await expect(page.locator('.ui-reaction-chip--toggle')).toHaveCount(0)
  await expect(page.locator('.ui-reaction-bar [aria-pressed]')).toHaveCount(0)

  // 2. Read-side UI with route-augmented real envelopes (writes stay disabled in PR 6)
  const augmentMessage = (msg: Message, observedSeq: number) => {
    if (!targetIds.has(msg.id) || msg.deleted) return
    msg.reactions_version = Math.max(msg.created_seq, observedSeq)
    msg.reactions = [
      { emoji: '👍', count: REACTOR_PAGE_SIZE + 1 },
      { emoji: '🎉', count: 1 },
    ]
    msg.my_reactions = ['👍']
  }

  await page.route(
    (url) => url.pathname === `/api/v1/orgs/${org}/initial-timeline` && url.searchParams.get('channel_id') === channel.id,
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['InitialTimelineResponse']
      if (body.timeline) {
        const observedSeq = body.timeline.page.observed_seq
        for (const item of body.timeline.page.items) {
          if (item.kind === 'message') augmentMessage(item.message, observedSeq)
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
        if (item.kind === 'message') augmentMessage(item.message, body.observed_seq)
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
      for (const msg of body.messages) augmentMessage(msg, body.observed_seq)
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(
    (url) => url.pathname.startsWith(`${channelApi}/topics/`) && url.pathname.endsWith('/messages'),
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['MessagePage']
      for (const msg of body.messages) augmentMessage(msg, body.observed_seq)
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(
    (url) => url.pathname.startsWith(`${channelApi}/messages/`) && url.pathname.endsWith('/chain'),
    async (route) => {
      const response = await secretSafe(() => route.fetch())
      const body = (await secretSafe(() => response.json())) as components['schemas']['ReplyChainPage']
      for (const msg of body.messages) augmentMessage(msg, body.observed_seq)
      await route.fulfill({ response, json: body })
    },
  )

  await page.route(`**${channelApi}/messages/*/reactions/*/members*`, async (route) => {
    const url = new URL(route.request().url())
    const cursor = url.searchParams.get('cursor')
    const payload = cursor === makeMemberId(REACTOR_PAGE_SIZE) ? buildSecondReactorPage() : buildFirstReactorPage()
    await route.fulfill({ status: 200, json: payload })
  })

  await page.reload()
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
  await expect(mainRow).toBeVisible()

  // Main timeline: chips rendered with counts and own highlight; still no write controls
  const thumbsLabel = `いいね ${REACTOR_PAGE_SIZE + 1}件（リアクション済み）、リアクションしたメンバーを表示`
  const partyLabel = 'お祝い 1件、リアクションしたメンバーを表示'
  const thumbsChip = mainRow.getByRole('button', { name: thumbsLabel })
  const partyChip = mainRow.getByRole('button', { name: partyLabel })
  await expect(thumbsChip).toBeVisible()
  await expect(thumbsChip).toHaveAttribute('aria-current', 'true')
  await expect(partyChip).toBeVisible()
  await expect(partyChip).not.toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('button', { name: 'リアクションを追加' })).toHaveCount(0)
  await expect(page.locator('.ui-reaction-bar [aria-pressed]')).toHaveCount(0)

  // Keyboard navigation: focus row via ArrowUp from empty composer, Tab across sender button to chip, Enter to open reactor list
  const composer = page.locator('#main-content').getByRole('textbox', { name: 'メッセージ', exact: true })
  await composer.focus()
  await page.keyboard.press('ArrowUp')
  await expect(mainRow).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(mainRow.locator('button.ui-message-row__sender')).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(thumbsChip).toBeFocused()
  await page.keyboard.press('Enter')

  const dialog = page.getByRole('dialog', { name: '👍 いいね のリアクション' })
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.ui-reactor-list__item')).toHaveCount(REACTOR_PAGE_SIZE)
  await expect(dialog.getByText('Alice', { exact: true })).toBeVisible()

  await dialog.getByRole('button', { name: 'さらに読み込む' }).click()
  await expect(dialog.locator('.ui-reactor-list__item')).toHaveCount(REACTOR_PAGE_SIZE + 1)
  await expect(dialog.getByText('佐藤 健（無効）', { exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'さらに読み込む' })).toHaveCount(0)

  // Esc closes dialog and restores focus to the chip
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(thumbsChip).toBeFocused()

  // 3. Reply view: open reply panel and verify chips, own highlight, reactor list, and no write controls
  const replyRootRow = page.locator('#main-content .ui-message-row', { hasText: 'Reaction reply root' })
  await replyRootRow.getByRole('button', { name: '返信 1件›' }).click()
  const replyPanel = page.locator('#panel-content')
  const replyRow = replyPanel.locator('.ui-message-row', { hasText: 'Reaction reply message' })
  await expect(replyRow).toBeVisible()
  const replyThumbs = replyRow.getByRole('button', { name: thumbsLabel })
  await expect(replyThumbs).toBeVisible()
  await expect(replyThumbs).toHaveAttribute('aria-current', 'true')
  await expect(replyPanel.getByRole('button', { name: 'リアクションを追加' })).toHaveCount(0)
  await expect(replyPanel.locator('.ui-reaction-bar [aria-pressed]')).toHaveCount(0)

  await replyThumbs.click()
  await expect(dialog).toBeVisible()
  // Escape after the first page arrives: a page load must not detach the open dialog.
  await expect(dialog.locator('.ui-reactor-list__item')).toHaveCount(REACTOR_PAGE_SIZE)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  // 4. Topic view: open topic from summary line and verify chips, own highlight, reactor list, and no write controls
  await page.locator('#main-content button[data-topic-id]').click()
  const topicRow = page.locator('#main-content .ui-message-row', { hasText: 'Reaction topic message' })
  await expect(topicRow).toBeVisible()
  const topicThumbs = topicRow.getByRole('button', { name: thumbsLabel })
  await expect(topicThumbs).toBeVisible()
  await expect(topicThumbs).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('button', { name: 'リアクションを追加' })).toHaveCount(0)
  await expect(page.locator('.ui-reaction-bar [aria-pressed]')).toHaveCount(0)

  await topicThumbs.click()
  await expect(dialog).toBeVisible()
  await expect(dialog.locator('.ui-reactor-list__item')).toHaveCount(REACTOR_PAGE_SIZE)
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()

  expect(reactionPosts).toEqual([])
})
