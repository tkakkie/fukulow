import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import type { components, ClientMessage, ServerEvent } from '../src/api-schema.d.ts'
import type { PrefetchEvidence } from '../src/prefetch-evidence.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

const uid = () => crypto.randomUUID()
const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const timelinePath = (org: string, channel: string) => `/api/v1/orgs/${org}/channels/${channel}/timeline`
const channelButton = (page: Page, id: string) => page.locator(`[data-channel-id="${id}"] .ui-list-row-group:not(.ui-list-row-group--topic) > button.ui-list-row`)
const pointer = { isPrimary: true, button: 0, buttons: 1, pointerType: 'mouse', pointerId: 1, bubbles: true }

async function message(request: APIRequestContext, org: string, channel: string, body: string) {
  const res = await secretSafe(() => request.post(`/api/v1/orgs/${org}/channels/${channel}/messages`, {
    data: { client_message_id: uid(), body },
  }))
  expect(res.status()).toBe(201)
  return await res.json() as components['schemas']['Message']
}

async function viewer(owner: APIRequestContext, request: APIRequestContext, org: string, role: 'member' | 'guest', name = 'Timeline viewer') {
  const email = `prefetch-${uid()}@example.invalid`
  const password = 'prefetch test password only'
  const invites = `/api/v1/orgs/${org}/invites`
  const invite = await secretSafe(() => owner.post(invites, { data: { role, email } }))
  expect(invite.status()).toBe(201)
  const { token } = await secretSafe(() => invite.json()) as components['schemas']['InviteResponse']
  const accepted = await secretSafe(() => request.post(`${invites}/accept`, { data: { token, email, password, name } }))
  expect(accepted.ok()).toBe(true)
  const identity = await secretSafe(() => accepted.json()) as components['schemas']['Identity']
  expect((await secretSafe(() => request.post('/api/v1/session', { data: { email, password } }))).ok()).toBe(true)
  return identity.member.id
}

async function bootstrap(page: Page, org: string, start: string, latency: 'slow' | 'fast') {
  const startupNormal = new Set<string>()
  const base = `/api/v1/orgs/${org}/`
  if (latency === 'slow') {
    const eligible = (url: URL) => url.pathname.startsWith(base) &&
      url.pathname !== `${base}startup` && url.pathname !== `${base}initial-timeline`
    page.on('requestfinished', request => {
      const url = new URL(request.url())
      if (request.method() === 'GET' && eligible(url)) startupNormal.add(url.pathname)
    })
    await page.route(eligible, async route => {
      if (route.request().method() === 'GET') await delay(120)
      await route.fallback().catch(() => {})
    })
  } else {
    // Keep measured header waits below the gate regardless of browser or server scheduling.
    await page.addInitScript(() => { performance.now = () => 0 })
  }
  await page.goto(`/o/${org}/c/${start}`)
  await expect(page.getByRole('textbox', { name: 'メッセージ' })).toBeEnabled()
  if (latency === 'slow') await expect.poll(() => startupNormal.size).toBeGreaterThanOrEqual(4)
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
}

function observeRequests(page: Page, path: string) {
  const requests: string[] = []
  page.on('request', request => {
    if (new URL(request.url()).pathname === path) requests.push(request.method())
  })
  return requests
}

type ReadProbe = typeof globalThis & {
  __fukulowPrefetchEvidence?: (event: PrefetchEvidence) => void
  startedReads: string[]
}

async function recordReadStarts(page: Page) {
  await page.addInitScript(() => {
    const probe = globalThis as ReadProbe
    probe.startedReads = []
    probe.__fukulowPrefetchEvidence = event => {
      if (event.kind === 'request' && event.state === 'started') probe.startedReads.push(event.path.split('?')[0])
    }
  })
}

async function expectNoReadStarts(page: Page, paths: string[]) {
  // The API emits this event synchronously before fetch, so the dispatched input has already been recorded.
  expect(await page.evaluate(watched => (globalThis as ReadProbe).startedReads.filter(path => watched.includes(path)), paths)).toEqual([])
}

async function confirmSelection(page: Page, browser: Browser, baseURL: string | undefined, denial: boolean) {
  const org = await signInOwner(page.request)
  const base = `/api/v1/orgs/${org}`
  const start = await createChannel(page.request, org, `start-${uid()}`)
  const privateChannel = await secretSafe(() => page.request.post(`${base}/channels`, { data: { name: `target-${uid()}`, visibility: 'private' } }))
  expect(privateChannel.status()).toBe(201)
  const target = await privateChannel.json() as components['schemas']['Channel']
  const targetBody = `private first page ${uid()}`
  const sent = await message(page.request, org, target.id, targetBody)
  const context = await browser.newContext({ baseURL })
  const app = await context.newPage()
  const history = timelinePath(org, target.id)
  const grant = `${base}/channels/${target.id}/members`
  try {
    const member = await viewer(page.request, context.request, org, 'member')
    expect((await secretSafe(() => page.request.post(grant, { data: { member_id: member } }))).ok()).toBe(true)
    let subscribeCount = 0
    let release!: () => void
    const confirmation = new Promise<void>(resolve => { release = resolve })
    let confirmed = false
    await app.routeWebSocket(/\/ws$/, socket => {
      const server = socket.connectToServer()
      socket.onMessage(frame => {
        const msg = JSON.parse(frame.toString()) as ClientMessage
        if (msg.type === 'subscribe' && msg.channel_id === target.id) subscribeCount++
        server.send(frame)
      })
      server.onMessage(frame => {
        const event = JSON.parse(frame.toString()) as ServerEvent
        if (denial && event.type === 'channel_access_revoked' && event.channel_id === target.id) return
        if (event.type === 'subscribed' && event.channel_id === target.id) {
          confirmed = true
          void confirmation.then(() => socket.send(frame))
        } else socket.send(frame)
      })
    })
    const requests = observeRequests(app, history)
    const readWrites = observeRequests(app, `${base}/channels/${target.id}/read`)
    await bootstrap(app, org, start.id, 'slow')
    const row = channelButton(app, target.id)
    await expect(row).toBeVisible()
    const response = app.waitForResponse(res => new URL(res.url()).pathname === history)
    await row.dispatchEvent('pointerdown', pointer)
    const early = await response
    expect(early.status()).toBe(200)
    await early.finished()
    expect(requests).toEqual(['GET'])
    expect(subscribeCount).toBe(0)
    expect(readWrites).toEqual([])
    await expect(app.locator(`[data-message-id="${sent.id}"]`)).toHaveCount(0)
    if (denial) {
      expect((await secretSafe(() => page.request.delete(`${grant}/${member}`))).ok()).toBe(true)
      expect((await secretSafe(() => context.request.get(history))).status()).toBe(404)
      expect((await secretSafe(() => page.request.get(history))).status()).toBe(200)
    }
    await row.dispatchEvent('click')
    await expect.poll(() => subscribeCount).toBe(1)
    if (denial) {
      await expect(app.getByText('このチャンネルは利用できません。', { exact: true })).toBeVisible()
      await expect(app.locator(`[data-message-id="${sent.id}"]`)).toHaveCount(0)
      expect(confirmed).toBe(false)
    } else {
      await expect.poll(() => confirmed).toBe(true)
      await expect(app.locator(`[data-message-id="${sent.id}"]`)).toHaveCount(0)
      expect(readWrites).toEqual([])
      release()
      await expect(app.getByRole('article').filter({ hasText: targetBody })).toBeVisible()
    }
    expect(requests).toEqual(['GET'])
  } finally {
    await context.close()
  }
}

test('Channel press stays private until subscribe confirmation', async ({ page, browser, baseURL }) => {
  await confirmSelection(page, browser, baseURL, false)
})

test('Channel press stays private on subscription denial after access loss', async ({ page, browser, baseURL }) => {
  await confirmSelection(page, browser, baseURL, true)
})

async function cancelPress(page: Page, cancel: 'move' | 'leave') {
  const org = await signInOwner(page.request)
  const start = await createChannel(page.request, org, `start-${uid()}`)
  const target = await createChannel(page.request, org, `target-${uid()}`)
  const history = timelinePath(org, target.id)
  const requests = observeRequests(page, history)
  let release!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  try {
    await recordReadStarts(page)
    await bootstrap(page, org, start.id, 'slow')
    await page.route(url => url.pathname === history, async route => {
      await blocked
      await route.continue().catch(() => {})
    })
    const row = channelButton(page, target.id)
    await row.dispatchEvent('pointerenter', pointer)
    await row.focus()
    await row.dispatchEvent('pointerdown', { ...pointer, button: 2 })
    await expectNoReadStarts(page, [history])
    const targetResponse = page.waitForRequest(req => new URL(req.url()).pathname === history)
    const failed = page.waitForEvent('requestfailed', req => new URL(req.url()).pathname === history)
    await row.dispatchEvent('pointerdown', pointer)
    await targetResponse
    await row.dispatchEvent(cancel === 'move' ? 'pointermove' : 'pointerleave', { ...pointer, clientX: 20 })
    release()
    await failed
    expect(requests).toEqual(['GET'])
    await expect(page).toHaveURL(new RegExp(`/c/${start.id}$`))
  } finally { release() }
}

test('hover, focus and a secondary press issue no Channel GET and dragging cancels the primary press', async ({ page }) => {
  await cancelPress(page, 'move')
})

test('leaving the Channel row cancels the primary press', async ({ page }) => {
  await cancelPress(page, 'leave')
})

test('fast latency keeps keyboard and pointer selection on the ordinary path', async ({ page }) => {
  const org = await signInOwner(page.request)
  const start = await createChannel(page.request, org, `start-${uid()}`)
  const target = await createChannel(page.request, org, `target-${uid()}`)
  const other = await createChannel(page.request, org, `keyboard-${uid()}`)
  for (const id of [target.id, other.id]) await message(page.request, org, id, `authorized ${id}`)
  const pointerPath = timelinePath(org, target.id)
  const keyboardPath = timelinePath(org, other.id)
  const requests = observeRequests(page, pointerPath)
  const keyboard = observeRequests(page, keyboardPath)
  await recordReadStarts(page)
  await bootstrap(page, org, start.id, 'fast')
  const row = channelButton(page, target.id)
  await row.dispatchEvent('pointerdown', pointer)
  await expectNoReadStarts(page, [pointerPath])
  await row.dispatchEvent('click')
  await expect(page.getByRole('article').filter({ hasText: `authorized ${target.id}` })).toBeVisible()
  expect(requests).toEqual(['GET'])
  const keyRow = channelButton(page, other.id)
  await keyRow.focus()
  await expectNoReadStarts(page, [keyboardPath])
  await keyRow.press('Enter')
  await expect(page.getByRole('article').filter({ hasText: `authorized ${other.id}` })).toBeVisible()
  expect(keyboard).toEqual(['GET'])
})

test('Timeline access denies a private non-member, an ungranted Guest on both visibilities, a foreign Organization and an ended Session', async ({ page, browser, baseURL }) => {
  const org = await signInOwner(page.request)
  const base = `/api/v1/orgs/${org}`
  const pub = await createChannel(page.request, org, `public-${uid()}`)
  const res = await secretSafe(() => page.request.post(`${base}/channels`, { data: { name: `private-${uid()}`, visibility: 'private' } }))
  expect(res.status()).toBe(201)
  const priv = await res.json() as components['schemas']['Channel']
  const member = await browser.newContext({ baseURL })
  const guest = await browser.newContext({ baseURL })
  try {
    await viewer(page.request, member.request, org, 'member')
    const guestId = await viewer(page.request, guest.request, org, 'guest')
    const check = (request: APIRequestContext, ch: string, organization = org) => secretSafe(() => request.get(timelinePath(organization, ch)))
    expect((await check(page.request, priv.id)).status()).toBe(200)
    expect((await check(member.request, pub.id)).status()).toBe(200)
    expect((await check(member.request, priv.id)).status()).toBe(404)
    expect((await check(guest.request, priv.id)).status()).toBe(404)
    expect((await check(guest.request, pub.id)).status()).toBe(404)
    expect((await check(member.request, pub.id, uid())).status()).toBe(404)
    expect((await secretSafe(() => page.request.post(`${base}/channels/${pub.id}/members`, { data: { member_id: guestId } }))).ok()).toBe(true)
    expect((await check(guest.request, pub.id)).status()).toBe(200)
    expect((await check(guest.request, priv.id)).status()).toBe(404)
    expect((await secretSafe(() => guest.request.delete('/api/v1/session'))).status()).toBe(204)
    expect((await check(guest.request, pub.id)).status()).toBe(401)
    expect((await check(member.request, pub.id)).status()).toBe(200)
  } finally { await member.close(); await guest.close() }
})

test('one qualified Channel press reuses the selection timeline GET', async ({ page, browser, baseURL }) => {
  const org = await signInOwner(page.request)
  const start = await createChannel(page.request, org, `start-${uid()}`)
  const target = await createChannel(page.request, org, `target-${uid()}`)
  const startBody = `settled-start control ${uid()}`
  await message(page.request, org, start.id, startBody)
  const body = `path-count control ${uid()}`
  await message(page.request, org, target.id, body)
  const history = timelinePath(org, target.id)
  async function visit(press: boolean) {
    const context = await browser.newContext({ baseURL })
    try {
      await signInOwner(context.request)
      const app = await context.newPage()
      await bootstrap(app, org, start.id, 'slow')
      const startRow = app.getByRole('article').filter({ hasText: startBody })
      await expect(startRow).toBeVisible()
      await expect(startRow.locator('.ui-message-row__sender')).not.toHaveText('メンバー')
      const requests = observeRequests(app, history)
      const row = channelButton(app, target.id)
      if (press) {
        const request = app.waitForRequest(req => new URL(req.url()).pathname === history)
        await row.dispatchEvent('pointerdown', pointer)
        await request
      }
      await row.dispatchEvent('click')
      await expect(app.getByRole('article').filter({ hasText: body })).toBeVisible()
      return requests
    } finally { await context.close() }
  }
  const before = await visit(false)
  const after = await visit(true)
  expect(before).toEqual(['GET'])
  expect(after).toEqual(before)
})

test('Topic, Message, Reply and DM controls ignore pointer intent on a qualified link', async ({ page, browser, baseURL }) => {
  const org = await signInOwner(page.request)
  const start = await createChannel(page.request, org, `start-${uid()}`)
  const cold = await createChannel(page.request, org, `cold-${uid()}`)
  const root = await message(page.request, org, start.id, 'root for the Reply control')
  const base = `/api/v1/orgs/${org}`
  const topicResponse = await secretSafe(() => page.request.post(`${base}/channels/${start.id}/messages`, {
    data: { client_message_id: uid(), body: 'Topic first Message', topic_name: 'Pointer control Topic' },
  }))
  expect(topicResponse.status()).toBe(201)
  const topic = await topicResponse.json() as components['schemas']['Message']
  const context = await browser.newContext({ baseURL })
  try {
    const peerName = `Pointer peer ${uid()}`
    const member = await viewer(page.request, context.request, org, 'member', peerName)
    const dmResponse = await secretSafe(() => page.request.post(`${base}/dms`, { data: { member_id: member } }))
    expect(dmResponse.ok()).toBe(true)
    const dm = await dmResponse.json() as components['schemas']['Dm']
    await recordReadStarts(page)
    await bootstrap(page, org, start.id, 'slow')
    const unwanted = [
      `${base}/channels/${start.id}/topics/${topic.topic_id}/messages`,
      `${base}/channels/${start.id}/messages/${root.id}/chain`,
      `${base}/channels/${dm.id}/messages`,
      timelinePath(org, dm.id),
    ]
    const messageRow = page.locator(`[data-message-id="${root.id}"]`).first()
    const controls = [
      page.locator(`#main-content button[data-topic-id="${topic.topic_id}"]`),
      messageRow,
      messageRow.getByRole('button', { name: /返信/ }),
      page.getByRole('region', { name: 'ダイレクトメッセージ' }).getByRole('button', { name: `💬 ${peerName}`, exact: true }),
    ]
    for (const control of controls) {
      await expect(control).toBeVisible()
      await control.dispatchEvent('pointerdown', pointer)
      await control.dispatchEvent('pointerleave', pointer)
    }
    const sent = page.waitForRequest(req => new URL(req.url()).pathname === timelinePath(org, cold.id))
    await channelButton(page, cold.id).dispatchEvent('pointerdown', pointer)
    await sent
    await expectNoReadStarts(page, unwanted)
  } finally { await context.close() }
})
