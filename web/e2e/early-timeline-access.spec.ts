import { expect, test, type APIRequestContext, type Page } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

async function invite(owner: APIRequestContext, viewer: APIRequestContext, org: string, role: 'member' | 'guest') {
  const email = `early-timeline-${crypto.randomUUID()}@example.invalid`
  const password = 'early Timeline test password'
  const base = `/api/v1/orgs/${org}/invites`
  const created = await secretSafe(() => owner.post(base, { data: { email, role } }))
  expect(created.status()).toBe(201)
  const { token } = await secretSafe(() => created.json()) as components['schemas']['InviteResponse']
  const accepted = await secretSafe(() => viewer.post(`${base}/accept`, { data: { token, email, password, name: 'Timeline viewer' } }))
  expect(accepted.ok()).toBe(true)
  const identity = await secretSafe(() => accepted.json()) as components['schemas']['Identity']
  const signedIn = await secretSafe(() => viewer.post('/api/v1/session', { data: { email, password } }))
  expect(signedIn.ok()).toBe(true)
  return identity.member.id
}

async function holdWasm(page: Page) {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  await page.route('**/*.wasm', async route => { await gate; await route.continue() })
  return release
}

for (const fallback of [false, true]) for (const denial of ['private Channel non-member', 'ungranted Guest', 'DM non-participant', 'lost Organization Membership'] as const) {
  test(`the early Timeline denies ${denial} with an authorized control${fallback ? ' on fallback' : ''}`, async ({ page: ownerPage, browser, baseURL }) => {
    const owner = ownerPage.request
    const org = await signInOwner(owner)
    const context = await browser.newContext({ baseURL })
    const peer = await browser.newContext({ baseURL })
    try {
      const viewer = await invite(owner, context.request, org, denial === 'ungranted Guest' ? 'guest' : 'member')
      const base = `/api/v1/orgs/${org}`
      const name = `early-access-${crypto.randomUUID()}`
      let id: string
      if (denial === 'private Channel non-member') {
        const created = await secretSafe(() => owner.post(`${base}/channels`, { data: { name, visibility: 'private' } }))
        expect(created.status()).toBe(201)
        id = (await created.json() as components['schemas']['Channel']).id
      } else if (denial === 'DM non-participant') {
        const participant = await invite(owner, peer.request, org, 'member')
        const opened = await secretSafe(() => owner.post(`${base}/dms`, { data: { member_id: participant } }))
        expect(opened.ok()).toBe(true)
        id = (await opened.json() as components['schemas']['Dm']).id
      } else {
        id = (await createChannel(owner, org, name)).id
      }
      const history = `${base}/channels/${id}`
      const sent = await secretSafe(() => owner.post(`${history}/messages`, { data: { body: name, client_message_id: crypto.randomUUID() } }))
      expect(sent.status()).toBe(201)
      const message = await sent.json() as components['schemas']['Message']
      const viewerPage = await context.newPage()
      const releaseOwner = fallback ? () => {} : await holdWasm(ownerPage)
      const releaseViewer = fallback ? () => {} : await holdWasm(viewerPage)
      const path = `/o/${org}/c/${id}`
      const timeline = `${history}/timeline`
      const startup = `${base}/startup`
      const initial = `${base}/initial-timeline`
      const listOnly = (url: URL) => url.pathname === startup && url.searchParams.get('timeline') === 'false'
      const initialRead = (url: URL) => url.pathname === initial && url.searchParams.get('channel_id') === id
      const selectedRead = fallback ? (url: URL) => url.pathname === timeline : initialRead
      const response = (page: Page, matches: (url: URL) => boolean) =>
        page.waitForResponse(r => r.request().method() === 'GET' && matches(new URL(r.url())), { timeout: 5_000 })
      const selectedUrl = `${initial}?channel_id=${id}`
      const listUrl = `${startup}?timeline=false`
      if (fallback) {
        for (const page of [ownerPage, viewerPage]) {
          await page.route(initialRead, route => route.fulfill({ status: 503, json: { error: 'unavailable' } }))
        }
      }
      try {
        const [control] = await Promise.all([response(ownerPage, selectedRead), ownerPage.goto(path)])
        const expectedPage = { items: [{ kind: 'message', message: { id: message.id, body: name } }] }
        if (fallback) {
          expect(control.status()).toBe(200)
          expect(await control.json()).toMatchObject(expectedPage)
        }
        const initialControl = fallback ? await secretSafe(() => owner.get(selectedUrl)) : control
        expect(initialControl.status()).toBe(200)
        const data = await initialControl.json() as components['schemas']['InitialTimelineResponse']
        expect(data.timeline?.page).toMatchObject(expectedPage)

        const lostMembership = denial === 'lost Organization Membership'
        if (lostMembership) {
          // L and T race /me. Revoke once after /me succeeds and before issuing either real read.
          const checked = response(viewerPage, url => url.pathname === `${base}/me`)
          const revoked = checked.then(async result => {
            expect(result.status()).toBe(200)
            const deactivated = await secretSafe(() => owner.post(`${base}/members/${viewer}/deactivate`))
            expect(deactivated.ok()).toBe(true)
          })
          await viewerPage.route(url => selectedRead(url) || (!fallback && listOnly(url)), async route => {
            await revoked
            await route.continue()
          })
        }
        const [result, list] = await Promise.all([
          response(viewerPage, selectedRead),
          fallback ? undefined : response(viewerPage, listOnly),
          viewerPage.goto(path),
        ])
        const expectedError = { error: lostMembership ? 'organization_unavailable' : 'channel not found' }
        const timelineResults = fallback ? [result, await secretSafe(() => viewerPage.request.get(selectedUrl))] : [result]
        for (const denied of timelineResults) {
          expect(denied.status()).toBe(404)
          expect(await denied.json()).toEqual(expectedError)
        }
        const listResult = list ?? await secretSafe(() => viewerPage.request.get(listUrl))
        if (lostMembership) {
          expect(listResult.status()).toBe(404)
          expect(await listResult.json()).toEqual(expectedError)
        } else {
          expect(listResult.status()).toBe(200)
          const listed = await listResult.json() as components['schemas']['StartupResponse']
          expect(listed.timeline).toBeNull()
          expect(listed.channel_list.channels.some(channel => channel.id === id)).toBe(false)
        }
        releaseOwner(); releaseViewer()
        await expect(ownerPage.getByRole('article').filter({ hasText: name })).toBeVisible()
        await expect(viewerPage.getByText(lostMembership ? 'この組織は利用できません。' : 'このチャンネルは利用できません。', { exact: true })).toBeVisible()
        await expect(viewerPage.locator(`[data-message-id="${message.id}"]`)).toHaveCount(0)
      } finally { releaseOwner(); releaseViewer() }
    } finally { await peer.close(); await context.close() }
  })
}
