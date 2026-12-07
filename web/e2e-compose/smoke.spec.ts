import { expect, test } from '@playwright/test'
import type { ServerEvent } from '../src/api-schema.d.ts'
import { createChannelApi, ensureOwnerAndSignIn, inviteAndSignInPeerViaUi } from './helpers.ts'

test('a signed-in Member loads Channels and receives an Owner Message live', async ({ page, browser, baseURL }) => {
  const suffix = crypto.randomUUID().slice(0, 8)
  const orgId = await ensureOwnerAndSignIn(page)
  const channel = await createChannelApi(page.request, orgId, `smoke-${suffix}`)
  const body = `Compose smoke Message ${suffix}`
  let receivedLive = false
  // The invite helper uses waitForChannelListLoad around the Member's sign-in.
  const peer = await inviteAndSignInPeerViaUi(page, browser, baseURL!, 'member', suffix, peerPage => {
    peerPage.on('websocket', socket => socket.on('framereceived', ({ payload }) => {
      const event = JSON.parse(String(payload)) as ServerEvent
      if (event.type === 'message' && event.kind === 'create' &&
          event.message.channel_id === channel.id && event.message.body === body) receivedLive = true
    }))
  })

  try {
    expect(peer.initialChannels.map(entry => entry.id)).toContain(channel.id)
    await peer.page.getByRole('button', { name: `# ${channel.name}`, exact: true }).click()
    await expect(peer.page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

    await page.goto(`/o/${orgId}/c/${channel.id}`)
    await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
    const main = page.locator('#main-content')
    await main.getByRole('textbox', { name: 'メッセージ', exact: true }).fill(body)
    const acknowledgement = page.waitForResponse(response =>
      response.request().method() === 'POST' && new URL(response.url()).pathname.endsWith('/messages'),
    )
    await main.getByRole('button', { name: '送信', exact: true }).click()
    expect((await acknowledgement).status()).toBe(201)

    await expect(main.locator('.body').filter({ hasText: body })).toBeVisible()
    await expect.poll(() => receivedLive).toBe(true)
    await expect(peer.page.locator('#main-content .body').filter({ hasText: body })).toBeVisible()
  } finally {
    await peer.context.close()
  }
})
