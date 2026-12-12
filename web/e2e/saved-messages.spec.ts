import { expect, test, type WebSocketRoute } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

test('save -> 保存済み -> open after Move lands in the new Topic with highlight', async ({ page }) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `保存1578-${crypto.randomUUID()}`)
  const sourceTopic = `移動元-${crypto.randomUUID().slice(0, 8)}`
  const destTopic = `移動先-${crypto.randomUUID().slice(0, 8)}`
  const body = `移動後に開く保存メッセージ-${crypto.randomUUID().slice(0, 8)}`

  const sendRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
    data: {
      client_message_id: crypto.randomUUID(),
      body,
      topic_name: sourceTopic,
    },
  }))
  expect(sendRes.status()).toBe(201)
  const msg = await secretSafe(() => sendRes.json()) as components['schemas']['Message']

  await page.goto(`/o/${org}/c/${channel.id}/t/${msg.topic_id}`)
  const row = page.locator('article.ui-message-row', { hasText: body })
  await expect(row).toBeVisible()

  // Save the Message from its row action.
  const saveBtn = row.getByRole('button', { name: '保存', exact: true })
  await expect(saveBtn).toHaveAttribute('aria-pressed', 'false')
  await saveBtn.click()
  const unsaveBtn = row.getByRole('button', { name: '保存を解除', exact: true })
  await expect(unsaveBtn).toHaveAttribute('aria-pressed', 'true')

  // Move the Message chain to destTopic.
  const moveRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages/${msg.id}/move`, {
    data: {
      operation_id: crypto.randomUUID(),
      expected_version: msg.version,
      topic_name: destTopic,
    },
  }))
  expect(moveRes.ok()).toBe(true)

  // Open 保存済み from the rail and open the saved item in place.
  await page.getByRole('button', { name: '保存済み', exact: true }).click()
  await expect(page).toHaveURL(`/o/${org}/saved`)
  await expect(page.getByRole('heading', { name: '保存済み', exact: true })).toBeVisible()

  const savedItem = page.locator('article.saved-item', { hasText: body })
  await expect(savedItem).toBeVisible()
  await savedItem.getByRole('button', { name: 'メッセージを開く', exact: true }).click()

  // Resolves through the #1552 Message link flow into destTopic with highlight.
  await expect(page.getByRole('heading', { name: destTopic, exact: true })).toBeVisible()
  const movedRow = page.locator('article.ui-message-row', { hasText: body })
  await expect(movedRow).toBeVisible()
  await expect(movedRow).toHaveAttribute('aria-current', 'true')
})

test('Delete removes the item from 保存済み', async ({ page }) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `保存削除1578-${crypto.randomUUID()}`)
  const body = `削除される保存メッセージ-${crypto.randomUUID().slice(0, 8)}`

  const sendRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
    data: {
      client_message_id: crypto.randomUUID(),
      body,
    },
  }))
  expect(sendRes.status()).toBe(201)
  const msg = await secretSafe(() => sendRes.json()) as components['schemas']['Message']

  const saveRes = await secretSafe(() => page.request.put(`/api/v1/orgs/${org}/channels/${channel.id}/messages/${msg.id}/saved`))
  expect(saveRes.status()).toBe(204)

  let socket: WebSocketRoute | undefined
  let channelSubscribed = false
  await page.routeWebSocket(`**/api/v1/orgs/${org}/ws`, ws => {
    const server = ws.connectToServer()
    socket = ws
    server.onMessage(raw => {
      if (typeof raw === 'string') {
        const parsed = JSON.parse(raw) as { type?: string; channel_id?: string }
        if (parsed.type === 'subscribed' && parsed.channel_id === channel.id) channelSubscribed = true
      }
      ws.send(raw)
    })
  })

  // Open the Channel first so its WebSocket subscription is active, then open 保存済み while keeping it watched.
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.locator('article.ui-message-row', { hasText: body })).toBeVisible()
  await expect.poll(() => channelSubscribed).toBe(true)

  await page.getByRole('button', { name: '保存済み', exact: true }).click()
  await expect(page).toHaveURL(`/o/${org}/saved`)
  const savedItem = page.locator('article.saved-item', { hasText: body })
  await expect(savedItem).toBeVisible()

  // Message delete writes are off in the default E2E server (#287); inject an observed Delete
  // tombstone over the live WebSocket while 保存済み stays open and verify immediate removal without reopening.
  const deletedEvent: components['schemas']['ServerEvent'] = {
    type: 'message',
    kind: 'delete',
    seq: msg.version + 1,
    message: {
      id: msg.id,
      channel_id: msg.channel_id,
      client_message_id: msg.client_message_id,
      history_generation: msg.history_generation,
      sender: msg.sender,
      created_at: msg.created_at,
      created_seq: msg.created_seq,
      version: msg.version + 1,
      topic_id: msg.topic_id,
      reply_root_id: msg.reply_root_id,
      reply_to: msg.reply_to,
      deleted: true,
    },
  }
  socket!.send(JSON.stringify(deletedEvent))

  await expect(page).toHaveURL(`/o/${org}/saved`)
  await expect(savedItem).toHaveCount(0)
})

test('Organization switch shows only that Organization list in 保存済み', async ({ page }) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `組織切替1578-${crypto.randomUUID()}`)
  const org1Body = `組織1の保存メッセージ-${crypto.randomUUID().slice(0, 8)}`
  const org2Body = `組織2の保存メッセージ-${crypto.randomUUID().slice(0, 8)}`

  const sendRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
    data: { client_message_id: crypto.randomUUID(), body: org1Body },
  }))
  expect(sendRes.status()).toBe(201)
  const msg = await secretSafe(() => sendRes.json()) as components['schemas']['Message']
  const saveRes = await secretSafe(() => page.request.put(`/api/v1/orgs/${org}/channels/${channel.id}/messages/${msg.id}/saved`))
  expect(saveRes.status()).toBe(204)

  const identityResponse = await secretSafe(() => page.request.get('/api/v1/me'))
  expect(identityResponse.ok()).toBe(true)
  const identity = await secretSafe(() => identityResponse.json()) as components['schemas']['AccountIdentity']
  const memberResponse = await secretSafe(() => page.request.get(`/api/v1/orgs/${org}/me`))
  expect(memberResponse.ok()).toBe(true)
  const member = await secretSafe(() => memberResponse.json()) as components['schemas']['Identity']

  const other = '00000000-0000-0000-0000-000000000099'
  const otherChannelId = '00000000-0000-0000-0000-000000000098'
  const otherMsgId = '00000000-0000-0000-0000-000000000097'
  const otherOrganization = { ...identity.organizations[0]!, organization_id: other, name: 'Other Organization' }

  await page.route('**/api/v1/me', route => route.fulfill({
    json: { ...identity, organizations: [...identity.organizations, otherOrganization] },
  }))
  const otherChannels: components['schemas']['ChannelList'] = {
    history_generation: '00000000-0000-4000-8000-000000000515',
    channels: [],
  }
  const otherSavedItem: components['schemas']['SavedMessage'] = {
    saved_at: '2026-12-11T02:00:00Z',
    channel_kind: 'channel',
    message: {
      id: otherMsgId,
      channel_id: otherChannelId,
      client_message_id: '00000000-0000-0000-0000-000000000096',
      history_generation: '00000000-0000-4000-8000-000000000515',
      sender: member.member.id,
      body: org2Body,
      created_at: '2026-12-11T01:00:00Z',
      created_seq: 1,
      version: 1,
      topic_id: null,
      reply_root_id: null,
      reply_to: null,
      deleted: false,
      mentions: [],
      reactions: [],
    },
  }
  await page.route(`**/api/v1/orgs/${other}/**`, route => {
    const path = new URL(route.request().url()).pathname
    if (path.endsWith('/me')) return route.fulfill({ json: { ...member, organization: otherOrganization } })
    if (path.endsWith('/me/sections')) return route.fulfill({
      json: { generation: '0', sections: [], muted_channel_ids: [], other_channel_ids: [] } satisfies components['schemas']['SectionLayout'],
    })
    if (path.endsWith('/startup')) return route.fulfill({
      json: { channel_list: otherChannels, timeline: null } satisfies components['schemas']['StartupResponse'],
    })
    if (path.endsWith('/initial-timeline')) return route.fulfill({
      json: { timeline: null } satisfies components['schemas']['InitialTimelineResponse'],
    })
    if (path.endsWith('/channels')) return route.fulfill({ json: otherChannels })
    if (path.endsWith(`/channels/${otherChannelId}`)) return route.fulfill({
      json: {
        id: otherChannelId,
        name: 'other-general',
        visibility: 'public',
        archived: false,
        created_at: '2026-12-11T00:00:00Z',
        unread_count: 0,
        mention_unread_count: 0,
      },
    })
    if (path.endsWith('/members')) return route.fulfill({ json: { members: [] } })
    if (path.endsWith('/me/saved-messages/ids')) return route.fulfill({
      json: { message_ids: [otherMsgId], unavailable_count: 0 } satisfies components['schemas']['SavedMessageIds'],
    })
    if (path.endsWith('/me/saved-messages')) return route.fulfill({
      json: { items: [otherSavedItem], next_cursor: null, unavailable_count: 0 } satisfies components['schemas']['SavedMessagePage'],
    })
    return route.continue()
  })
  await page.routeWebSocket(`**/api/v1/orgs/${other}/ws`, () => {})

  await page.goto(`/o/${org}/saved`)
  await expect(page.locator('article.saved-item', { hasText: org1Body })).toBeVisible()
  await expect(page.locator('article.saved-item', { hasText: org2Body })).toHaveCount(0)

  // Switch to Other Organization and open 保存済み.
  await page.locator('.org-switcher__select').selectOption(other)
  await expect(page).toHaveURL(`/o/${other}`)
  await page.getByRole('button', { name: '保存済み', exact: true }).click()
  await expect(page).toHaveURL(`/o/${other}/saved`)
  await expect(page.locator('article.saved-item', { hasText: org2Body })).toBeVisible()
  await expect(page.locator('article.saved-item', { hasText: org1Body })).toHaveCount(0)
})
