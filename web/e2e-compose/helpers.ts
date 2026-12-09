import { setTimeout } from 'node:timers/promises'
import { expect, type APIRequestContext, type Browser, type BrowserContext, type Page, type Response, type WebSocket as ObservedWebSocket } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { secretSafe } from '../e2e/helpers.ts'

export { secretSafe }

export type AcceptInviteRequest = components['schemas']['AcceptInviteRequest']
export type AccountIdentity = components['schemas']['AccountIdentity']
export type AddChannelMemberRequest = components['schemas']['AddChannelMemberRequest']
export type Channel = components['schemas']['Channel']
export type ChannelList = components['schemas']['ChannelList']
export type CreateChannelRequest = components['schemas']['CreateChannelRequest']
export type CreateInviteRequest = components['schemas']['CreateInviteRequest']
export type Identity = components['schemas']['Identity']
export type InviteResponse = components['schemas']['InviteResponse']
export type Message = components['schemas']['Message']
export type ReadPosition = components['schemas']['ReadPosition']
export type Role = components['schemas']['Role']
export type InitialTimelineResponse = components['schemas']['InitialTimelineResponse']
export type SendMessageRequest = components['schemas']['SendMessageRequest']
export type SetupStatus = components['schemas']['SetupStatus']
export type StartupResponse = components['schemas']['StartupResponse']
export type TimelinePage = components['schemas']['TimelinePage']
export type TopicPage = components['schemas']['TopicPage']
export type TopicSummaryResponse = components['schemas']['TopicSummaryResponse']
export type UnreadChannel = components['schemas']['UnreadChannel']

export const owner = { email: 'owner@example.com', password: 'correct horse battery' }

export const panelOpener = (page: Page) =>
  page.getByRole('button', { name: /^パネルを開く\((?:⌘\.|Ctrl\+\.)\)$/ })

export function requireSetupToken(): string {
  if (!process.env.E2E_SETUP_TOKEN) throw new Error('Set E2E_SETUP_TOKEN for the disposable stack')
  return process.env.E2E_SETUP_TOKEN
}

/**
 * Ensures the single Owner setup has completed on the stack (through the product UI if still needed)
 * and signs `page` in as the Owner (`Alice` in `Acme`), returning the Organization ID.
 */
export async function ensureOwnerAndSignIn(page: Page): Promise<string> {
  await page.setViewportSize({ width: 1280, height: 800 })
  const statusRes = await secretSafe(() => page.request.get('/api/v1/setup'))
  expect(statusRes.ok()).toBe(true)
  const { setup_required } = (await secretSafe(() => statusRes.json())) as SetupStatus

  await page.goto('/')
  if (setup_required) {
    await page.getByLabel('組織名', { exact: true }).fill('Acme')
    await page.getByLabel('オーナーの名前', { exact: true }).fill('Alice')
    await page.getByLabel('メールアドレス', { exact: true }).fill(owner.email)
    await page.getByLabel('パスワード（12文字以上）', { exact: true }).fill(owner.password)
    const token = requireSetupToken()
    await secretSafe(() => page.getByLabel('セットアップトークン').fill(token))
    await page.getByRole('button', { name: 'セットアップして開始', exact: true }).click()
  } else {
    await page.getByLabel('メールアドレス', { exact: true }).fill(owner.email)
    await page.getByLabel('パスワード', { exact: true }).fill(owner.password)
    await page.getByRole('button', { name: 'ログイン', exact: true }).click()
  }
  await expect(page.getByText('Acme / Alice さん')).toBeVisible()

  const meRes = await secretSafe(() => page.request.get('/api/v1/me'))
  expect(meRes.ok()).toBe(true)
  const me = (await secretSafe(() => meRes.json())) as AccountIdentity
  return me.organizations[0].organization_id
}

export async function signInPage(page: Page, creds: { email: string; password: string }, expectedSummary: string): Promise<void> {
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto('/')
  await page.getByLabel('メールアドレス', { exact: true }).fill(creds.email)
  await page.getByLabel('パスワード', { exact: true }).fill(creds.password)
  await page.getByRole('button', { name: 'ログイン', exact: true }).click()
  await expect(page.getByText(expectedSummary)).toBeVisible()
}

export async function installSocketCloseHook(page: Page): Promise<ObservedWebSocket[]> {
  const sockets: ObservedWebSocket[] = []
  page.on('websocket', (socket) => {
    expect(new URL(socket.url()).protocol).toBe('wss:')
    sockets.push(socket)
  })
  await page.addInitScript(() => {
    const tracked: Array<{ close: (code?: number, reason?: string) => void }> = []
    let holdReconnect = false
    const pendingConnects: Array<() => void> = []
    const Original = window.WebSocket
    class HookedWebSocket {
      private real: WebSocket | null = null
      private closedByClient = false
      onopen: ((this: WebSocket, ev: Event) => unknown) | null = null
      onmessage: ((this: WebSocket, ev: MessageEvent) => unknown) | null = null
      onclose: ((this: WebSocket, ev: CloseEvent) => unknown) | null = null
      onerror: ((this: WebSocket, ev: Event) => unknown) | null = null
      constructor(url: string | URL, protocols?: string | string[]) {
        const openReal = () => {
          if (this.closedByClient) return
          const ws = protocols !== undefined ? new Original(url, protocols) : new Original(url)
          this.real = ws
          ws.onopen = (ev) => this.onopen?.call(ws, ev)
          ws.onmessage = (ev) => this.onmessage?.call(ws, ev)
          ws.onclose = (ev) => this.onclose?.call(ws, ev)
          ws.onerror = (ev) => this.onerror?.call(ws, ev)
        }
        if (holdReconnect) {
          pendingConnects.push(openReal)
        } else {
          openReal()
        }
        tracked.push(this)
      }
      send(data: string | Blob | BufferSource) {
        this.real?.send(data)
      }
      close(code?: number, reason?: string) {
        this.closedByClient = true
        this.real?.close(code, reason)
      }
    }
    window.WebSocket = HookedWebSocket as unknown as typeof WebSocket
    Object.assign(window, {
      closeTestSockets: () => {
        const toClose = tracked.splice(0, tracked.length)
        toClose.forEach((socket) => socket.close(4008, 'E2E reconnect'))
      },
      holdTestSockets: () => {
        holdReconnect = true
        const toClose = tracked.splice(0, tracked.length)
        toClose.forEach((socket) => socket.close(4008, 'E2E reconnect'))
      },
      releaseTestSockets: () => {
        holdReconnect = false
        while (pendingConnects.length > 0) {
          pendingConnects.shift()?.()
        }
      },
    })
  })
  return sockets
}

export async function closePageSockets(page: Page, sockets: ObservedWebSocket[]): Promise<void> {
  const oldSocket = sockets.at(-1)!
  const count = sockets.length
  const closed = new Promise<void>((resolve) => oldSocket.once('close', () => resolve()))
  await page.evaluate(() => (window as typeof window & { closeTestSockets: () => void }).closeTestSockets())
  await closed
  await expect.poll(() => sockets.length).toBeGreaterThan(count)
}

export async function holdPageSockets(page: Page, sockets: ObservedWebSocket[]): Promise<number> {
  const oldSocket = sockets.at(-1)!
  const count = sockets.length
  const closed = new Promise<void>((resolve) => oldSocket.once('close', () => resolve()))
  await page.evaluate(() => (window as typeof window & { holdTestSockets: () => void }).holdTestSockets())
  await closed
  return count
}

export async function releasePageSockets(
  page: Page,
  sockets: ObservedWebSocket[],
  countBefore: number,
): Promise<ObservedWebSocket> {
  await page.evaluate(() => (window as typeof window & { releaseTestSockets: () => void }).releaseTestSockets())
  await expect.poll(() => sockets.length).toBeGreaterThan(countBefore)
  return sockets.at(-1)!
}

export async function createChannelApi(
  request: APIRequestContext,
  orgId: string,
  name: string,
  visibility: 'public' | 'private' = 'public',
): Promise<Channel> {
  const data: CreateChannelRequest = { name, visibility }
  const res = await secretSafe(() => request.post(`/api/v1/orgs/${orgId}/channels`, { data }))
  expect(res.status()).toBe(201)
  return (await secretSafe(() => res.json())) as Channel
}

export async function sendFixtureMessage(...args: Parameters<typeof sendApiMessage>): Promise<Message> {
  // S6: burst 10, refill 1/s per Member across Channels and sessions. Earlier UI
  // sends may have spent the burst, so allow one token to refill before every POST.
  // Include a small timer margin; sendApiMessage still asserts 201 without retries.
  await setTimeout(1_010)
  return sendApiMessage(...args)
}

export async function sendApiMessage(
  request: APIRequestContext,
  orgId: string,
  channelId: string,
  body: Omit<SendMessageRequest, 'client_message_id'>,
): Promise<Message> {
  const data: SendMessageRequest = {
    client_message_id: crypto.randomUUID(),
    ...body,
  }
  const res = await secretSafe(() =>
    request.post(`/api/v1/orgs/${orgId}/channels/${channelId}/messages`, { data }),
  )
  expect(res.status()).toBe(201)
  return (await secretSafe(() => res.json())) as Message
}

export async function waitForChannelListLoad(page: Page, action: () => Promise<unknown>): Promise<UnreadChannel[]> {
  let latest: { response: Response; endpoint: string } | undefined
  const onResponse = (response: Response) => {
    if (response.request().method() !== 'GET' || !response.ok()) return
    const { pathname, searchParams } = new URL(response.url())
    const endpoint = /^\/api\/v1\/orgs\/[^/]+\/(startup|channels)$/.exec(pathname)?.[1]
    if (endpoint === 'channels' && searchParams.size !== 0
      && !(searchParams.size === 1 && searchParams.has('history_generation'))) return
    if (endpoint) {
      latest = { response, endpoint }
    }
  }
  page.on('response', onResponse)
  try {
    await action()
    // An empty list is valid for a Guest. Require a successful snapshot as well as the rendered column.
    await expect.poll(() => latest !== undefined, { message: 'Expected a successful Channel list response' }).toBe(true)
    const column = page.locator('#channel-content')
    await expect(column).toBeVisible()
    await expect(column.locator('[aria-label="チャンネルを読み込み中"]')).toHaveCount(0)
    await expect(column.getByText('チャンネルを読み込めませんでした。', { exact: true })).toHaveCount(0)
    const { response, endpoint } = latest!
    const body = await secretSafe(() => response.json())
    return endpoint === 'startup' ? (body as StartupResponse).channel_list.channels : (body as ChannelList).channels
  } finally {
    page.off('response', onResponse)
  }
}

export async function inviteAndSignInPeerViaUi(
  ownerPage: Page,
  browser: Browser,
  baseURL: string,
  role: Role,
  suffix: string,
  watchPage?: (page: Page) => void,
): Promise<{
  context: BrowserContext
  page: Page
  email: string
  password: string
  name: string
  memberId: string
  initialChannels: UnreadChannel[]
}> {
  const email = `peer-${role}-${suffix}@example.invalid`
  const name = `Peer-${role}-${suffix}`
  const password = `peer password ${suffix}`

  const memberDetails = ownerPage.locator('details.member-list')
  if (!(await memberDetails.evaluate((el: HTMLDetailsElement) => el.open))) {
    await memberDetails.locator('summary').click()
  }
  await memberDetails.getByLabel('メールアドレス', { exact: true }).fill(email)
  await memberDetails.getByLabel('招待するロール', { exact: true }).selectOption(role)
  const inviteResPromise = ownerPage.waitForResponse(
    (res) => res.request().method() === 'POST' && new URL(res.url()).pathname.endsWith('/invites'),
  )
  await memberDetails.getByRole('button', { name: '招待リンクを作成', exact: true }).click()
  expect((await inviteResPromise).ok()).toBe(true)

  const linkInput = memberDetails.getByLabel('招待リンク（7日間有効・1回限り）', { exact: true })
  await expect(linkInput).toBeVisible()
  const link = await secretSafe(() => linkInput.inputValue())

  const context = await browser.newContext({ baseURL, ignoreHTTPSErrors: true })
  const page = await context.newPage()
  watchPage?.(page)
  await page.setViewportSize({ width: 1280, height: 800 })
  await secretSafe(() => page.goto(link))

  const invitation = page.getByRole('region', { name: '招待を受ける', exact: true })
  await invitation.getByLabel('招待先のメールアドレス', { exact: true }).fill(email)
  await invitation.getByLabel('組織での名前', { exact: true }).fill(name)
  await invitation.getByLabel('新しいアカウントのパスワード（12文字以上）', { exact: true }).fill(password)
  await invitation.getByRole('button', { name: '招待を受ける', exact: true }).click()
  await expect(page.getByRole('status')).toHaveText('招待を受けました。ログインしてください。')

  await page.getByLabel('メールアドレス', { exact: true }).fill(email)
  await page.getByLabel('パスワード', { exact: true }).fill(password)
  const initialChannels = await waitForChannelListLoad(page, () =>
    page.getByRole('button', { name: 'ログイン', exact: true }).click(),
  )
  await expect(page.getByText(`Acme / ${name} さん`)).toBeVisible()

  const meRes = await secretSafe(() => page.request.get('/api/v1/me'))
  expect(meRes.ok()).toBe(true)
  const me = (await secretSafe(() => meRes.json())) as AccountIdentity
  const orgId = me.organizations[0].organization_id
  const orgMeRes = await secretSafe(() => page.request.get(`/api/v1/orgs/${orgId}/me`))
  expect(orgMeRes.ok()).toBe(true)
  const identity = (await secretSafe(() => orgMeRes.json())) as Identity

  return {
    context,
    page,
    email,
    password,
    name,
    memberId: identity.member.id,
    initialChannels,
  }
}
