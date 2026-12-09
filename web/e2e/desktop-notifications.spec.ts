import { randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import type { ChannelEventPage, Identity } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

// Full headless Chromium exposes the same permission via Notification.permission and requestPermission().
test.use({ channel: 'chromium' })

test('opts in from Settings and keeps a reload and another tab off with granted permission', async ({ page, context, baseURL }) => {
  await context.grantPermissions(['notifications'], { origin: baseURL })
  await signInOwner(page.request)
  await page.goto('/')
  const settings = page.getByRole('button', { name: '設定', exact: true })
  const notification = page.getByRole('checkbox', { name: 'デスクトップ通知' })
  await settings.click()
  await expect(notification).toBeEnabled()
  await expect(notification).not.toBeChecked()
  await notification.click()
  await expect(notification).toBeChecked()
  const other = await context.newPage()
  await other.goto('/')
  await other.getByRole('button', { name: '設定', exact: true }).click()
  await expect(other.getByRole('checkbox', { name: 'デスクトップ通知' })).toBeEnabled()
  await expect(other.getByRole('checkbox', { name: 'デスクトップ通知' })).not.toBeChecked()
  await other.close()
  await page.reload()
  await settings.click()
  await expect(notification).toBeEnabled()
  await expect(notification).not.toBeChecked()
})

test('Settings disables desktop notifications when Chromium denies permission', async ({ page, context, baseURL }) => {
  await context.grantPermissions([], { origin: baseURL })
  await signInOwner(page.request)
  await page.goto('/')
  await page.getByRole('button', { name: '設定', exact: true }).click()
  const notification = page.getByRole('checkbox', { name: 'デスクトップ通知' })
  await expect(notification).toBeDisabled()
  await expect(notification).not.toBeChecked()
  await expect(page.getByText('このブラウザーではデスクトップ通知を利用できません。')).toBeVisible()
})

test('an unwatched Mention burst uses one bounded event read after the authorized list refresh', async ({ page, context, browser, baseURL }) => {
  await context.grantPermissions(['notifications'], { origin: baseURL })
  const organization = await signInOwner(page.request)
  const root = `/api/v1/orgs/${organization}`
  const suffix = randomUUID()
  const watched = await createChannel(page.request, organization, `watched-${suffix}`)
  const unwatched = await createChannel(page.request, organization, `unwatched-${suffix}`)
  const reader = await secretSafe(async () => (await page.request.get(`${root}/me`)).json()) as Identity
  const email = `notifications-${suffix}@example.com`
  const invite = await secretSafe(() => page.request.post(`${root}/invites`, { data: { email, role: 'member' } }))
  expect(invite.status()).toBe(201)
  const token = (await secretSafe(() => invite.json())).token as string
  const sender = await browser.newContext({ baseURL })
  const password = 'correct horse battery'
  try {
    expect((await secretSafe(() => sender.request.post(`${root}/invites/accept`, { data: { token, email, password, name: '通知送信者' } }))).ok()).toBe(true)
    expect((await secretSafe(() => sender.request.post('/api/v1/session', { data: { email, password } }))).ok()).toBe(true)
    await page.goto(`/o/${organization}/c/${watched.id}`)
    await expect(page.getByRole('heading', { name: watched.name, exact: true })).toBeVisible()
    await page.getByRole('button', { name: '設定', exact: true }).click()
    const initialList = page.waitForResponse(async response => {
      if (new URL(response.url()).pathname !== `${root}/channels` || !response.ok()) return false
      const id = response.request().headers()['x-fukulow-read-id']
      return page.evaluate(readId => performance.getEntriesByName('fukulow:read:channels').some(entry => {
        const { detail } = entry as PerformanceMark
        return detail.id === readId && detail.reasons.includes('access')
      }), id)
    })
    await page.getByRole('checkbox', { name: 'デスクトップ通知' }).click()
    await expect(page.getByRole('checkbox', { name: 'デスクトップ通知' })).toBeChecked()
    await (await initialList).finished()

    let releaseList!: () => void
    const burstCommitted = new Promise<void>(resolve => { releaseList = resolve })
    // Let list reconciliation see the whole burst regardless of backend scheduling.
    await page.route(`**${root}/channels*`, async route => {
      if (new URL(route.request().url()).pathname === `${root}/channels`) await burstCommitted
      await route.continue()
    })
    const eventPath = `${root}/channels/${unwatched.id}/events`
    const reads: URLSearchParams[] = []
    page.on('request', request => {
      const url = new URL(request.url())
      if (url.pathname === eventPath) reads.push(url.searchParams)
    })
    const response = page.waitForResponse(res => new URL(res.url()).pathname === eventPath && res.ok())
    const count = 10
    try {
      for (let i = 0; i < count; i++) {
        const sent = await secretSafe(() => sender.request.post(`${root}/channels/${unwatched.id}/messages`, { data: {
          body: `@{member:${reader.member.id}}`, client_message_id: randomUUID(),
        } }))
        expect(sent.status()).toBe(201)
      }
    } finally { releaseList() }
    const pageOfEvents = await (await response).json() as ChannelEventPage
    expect(pageOfEvents.events).toHaveLength(count)
    expect(reads).toHaveLength(1)
    expect(reads[0].get('after_seq')).toBe('0')
    expect(reads[0].get('limit')).toBe('50')
    expect(reads[0].get('history_generation')).toBe(pageOfEvents.history_generation)
  } finally { await sender.close() }
})
