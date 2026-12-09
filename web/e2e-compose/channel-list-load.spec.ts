import { expect, test } from '@playwright/test'
import { ensureOwnerAndSignIn, waitForChannelListLoad } from './helpers.ts'

test('Channel list wait fails when startup and the fallback cannot load Channels', async ({ page }) => {
  const orgId = await ensureOwnerAndSignIn(page)
  const freshPage = await page.context().newPage()
  await freshPage.route(
    url => [`/api/v1/orgs/${orgId}/startup`, `/api/v1/orgs/${orgId}/channels`].includes(url.pathname),
    route => route.fulfill({ status: 503, json: { error: 'unavailable' } }),
  )

  await expect(waitForChannelListLoad(freshPage, () => freshPage.goto('/')))
    .rejects.toThrow('Expected a successful Channel list response')
  const loadError = freshPage.locator('#channel-content').getByRole('alert')
    .filter({ hasText: 'チャンネルを読み込めませんでした。' })
  await expect(loadError).toBeVisible()
})

test('Channel list wait ignores a successful archived Channel list', async ({ page }) => {
  const orgId = await ensureOwnerAndSignIn(page)
  const freshPage = await page.context().newPage()
  const channels = `/api/v1/orgs/${orgId}/channels`
  await freshPage.route(
    url => [channels, `/api/v1/orgs/${orgId}/startup`].includes(url.pathname),
    route => new URL(route.request().url()).searchParams.get('archived') === 'true'
      ? route.fulfill({ json: { channels: [] } })
      : route.fulfill({ status: 503, json: { error: 'unavailable' } }),
  )

  await expect(waitForChannelListLoad(freshPage, async () => {
    await freshPage.goto('/')
    const status = await freshPage.evaluate(async url => (await fetch(url)).status, `${channels}?archived=true`)
    expect(status).toBe(200)
  })).rejects.toThrow('Expected a successful Channel list response')
})
