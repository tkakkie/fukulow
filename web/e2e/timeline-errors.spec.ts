import { randomUUID } from 'node:crypto'
import { createChannel as createChannelViaApi, secretSafe, signInOwner } from './helpers.ts'
import { expect, test, type Locator, type Page, type WebSocketRoute } from '@playwright/test'
import type { ClientMessage, components, ServerEvent } from '../src/api-schema.d.ts'

type AcceptInviteRequest = components['schemas']['AcceptInviteRequest']
type AccountIdentity = components['schemas']['AccountIdentity']
type AddChannelMemberRequest = components['schemas']['AddChannelMemberRequest']
type Channel = components['schemas']['Channel']
type CreateChannelRequest = components['schemas']['CreateChannelRequest']
type CreateInviteRequest = components['schemas']['CreateInviteRequest']
type ErrorBody = components['schemas']['ErrorBody']
type Identity = components['schemas']['Identity']
type InviteResponse = components['schemas']['InviteResponse']
type Message = components['schemas']['Message']
type SendMessageRequest = components['schemas']['SendMessageRequest']
type SetupStatus = components['schemas']['SetupStatus']

const owner = { email: 'owner@example.com', password: 'correct horse battery' }
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

test.afterEach(async ({ page }) => {
  await page.goto('about:blank')
})

let channelSeq = 0
const nextChannelName = (prefix: string) => `${prefix}-${++channelSeq}-${Date.now()}`

function gate<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

async function signIn(page: Page): Promise<string> {
  const statusRes = await secretSafe(() => page.request.get('/api/v1/setup'))
  expect(statusRes.ok()).toBe(true)
  const { setup_required } = (await secretSafe(() => statusRes.json())) as SetupStatus

  await page.goto('/')
  if (setup_required) {
    await page.getByLabel('組織名').fill('Acme')
    await page.getByLabel('オーナーの名前').fill('Alice')
    await page.getByLabel('メールアドレス').fill(owner.email)
    await page.getByLabel('パスワード（12文字以上）').fill(owner.password)
    await secretSafe(() => page.getByLabel('セットアップトークン').fill(process.env.E2E_SETUP_TOKEN ?? 'playwright-setup-test-only'))
    await page.getByRole('button', { name: 'セットアップして開始' }).click()
  } else {
    await page.getByLabel('メールアドレス').fill(owner.email)
    await page.getByLabel('パスワード').fill(owner.password)
    await page.getByRole('button', { name: 'ログイン' }).click()
  }
  await expect(page.getByText('Acme / Alice さん')).toBeVisible()

  const meRes = await secretSafe(() => page.request.get('/api/v1/me'))
  expect(meRes.ok()).toBe(true)
  const me = (await secretSafe(() => meRes.json())) as AccountIdentity
  return me.organizations[0].organization_id
}

async function createChannel(page: Page, name: string): Promise<Channel> {
  const input = page.getByLabel('チャンネル名')
  const button = page.getByRole('button', { name: 'チャンネルを作成' })
  await input.fill(name)
  await expect(input).toHaveValue(name)
  await expect(button).toBeEnabled()
  const [res] = await Promise.all([
    page.waitForResponse(
      res => new URL(res.url()).pathname.endsWith('/channels') && res.request().method() === 'POST',
    ),
    button.click(),
  ])
  expect(res.ok()).toBe(true)
  const channel = (await secretSafe(() => res.json())) as Channel
  await expect(page.getByRole('heading', { name: channel.name })).toBeVisible()
  return channel
}

const errorJson = (error: string): { contentType: string; body: string } => ({
  contentType: 'application/json',
  body: JSON.stringify({ error } satisfies ErrorBody),
})

async function submitConfirmedMessage(page: Page, channelId: string, sendButton: Locator): Promise<void> {
  await expect(sendButton).toBeEnabled()
  const [res] = await Promise.all([
    page.waitForResponse(
      res => new URL(res.url()).pathname.endsWith(`/channels/${channelId}/messages`) && res.request().method() === 'POST',
    ),
    sendButton.click(),
  ])
  expect(res.status()).toBe(201)
}

async function sendConfirmedMessage(page: Page, channelId: string, body: string): Promise<void> {
  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })
  await composer.fill(body)
  await submitConfirmedMessage(page, channelId, sendButton)
  await expect(timeline.getByText('送信中…')).toHaveCount(0)
  await expect(timeline.getByText(body)).toBeVisible()
  await expect(composer).toHaveValue('')
}

async function reselectChannel(page: Page, viaName: string, targetName: string): Promise<void> {
  const nav = page.getByRole('navigation', { name: 'チャンネル' })
  await nav.getByRole('button', { name: viaName }).click()
  await expect(page.getByRole('heading', { name: viaName })).toBeVisible()
  await nav.getByRole('button', { name: targetName }).click()
  await expect(page.getByRole('heading', { name: targetName })).toBeVisible()
}

test('the first Channel creation press survives initial list loading and activity_ready', async ({ page }) => {
  const org = await signIn(page)
  const seed = await secretSafe(() => page.request.post(`/api/v1/orgs/${org}/channels`, {
    data: { name: nextChannelName('initial-list'), visibility: 'public' } satisfies CreateChannelRequest,
  }))
  expect(seed.status()).toBe(201)
  expect((await secretSafe(() => page.request.delete('/api/v1/session'))).status()).toBe(204)
  await page.goto('about:blank')

  const list = gate()
  const sections = gate()
  const identity = gate()
  const deliverReady = gate<() => void>()
  const orgPath = `**/api/v1/orgs/${org}`
  let meReads = 0
  let postCount = 0
  // Fall back from /startup so this test exercises the gated GET /channels loading-list path.
  await page.route(
    url => url.pathname === `/api/v1/orgs/${org}/startup`,
    route => route.fulfill({ status: 503, json: { error: 'unavailable' } satisfies ErrorBody }),
  )
  await page.route(orgPath + '/channels', async route => {
    if (route.request().method() === 'POST') postCount++
    else await list.promise
    await route.continue()
  })
  await page.route(orgPath + '/me/sections', async route => { await sections.promise; await route.continue() })
  await page.route(orgPath + '/me', async route => {
    if (++meReads > 1) await identity.promise
    await route.continue()
  })
  await page.routeWebSocket(orgPath + '/ws', ws => {
    const server = ws.connectToServer()
    server.onMessage(raw => {
      const event = JSON.parse(String(raw)) as ServerEvent
      if (event.type === 'activity_ready') deliverReady.resolve(() => ws.send(raw))
      else ws.send(raw)
    })
  })

  try {
    await signIn(page)
    const name = nextChannelName('first-press')
    const button = page.getByRole('button', { name: 'チャンネルを作成' })
    await page.getByLabel('チャンネル名').fill(name)
    await expect(page.getByLabel('チャンネルを読み込み中')).toBeVisible()
    await expect(button).toBeEnabled()
    const before = (await button.boundingBox())!
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
    await page.mouse.down()

    list.resolve()
    await expect(page.getByLabel('チャンネルを読み込み中')).toHaveCount(0)
    await expect(page.getByLabel('セクションを読み込み中')).toBeVisible()
    sections.resolve()
    await expect(page.getByLabel('セクションを読み込み中')).toHaveCount(0)
    expect(await button.boundingBox()).toEqual(before)

    const refreshing = page.waitForRequest(orgPath + '/me')
    const ready = await deliverReady.promise
    ready()
    await refreshing
    await expect(button).toBeEnabled()
    await page.mouse.up()
    await expect(button).toBeDisabled()
    expect(postCount).toBe(0)

    const created = page.waitForResponse(response => response.url().endsWith('/channels') && response.request().method() === 'POST')
    identity.resolve()
    expect((await created).status()).toBe(201)
    await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
    expect(postCount).toBe(1)
  } finally {
    list.resolve()
    sections.resolve()
    identity.resolve()
  }
})

test('keeps Channel name input focused when the initial Channel route opens', async ({ page }) => {
  const org = await signInOwner(page.request)
  await createChannelViaApi(page.request, org, nextChannelName('initial-focus'))
  const list = gate()
  await page.route(`**/api/v1/orgs/${org}/channels`, async route => {
    if (route.request().method() === 'GET') await list.promise
    await route.continue()
  })

  try {
    await page.goto('/')
    const input = page.getByLabel('チャンネル名')
    // Allow the initial route to open between the selection and insertion in fill().
    await input.selectText()
    await expect(input).toBeFocused()
    list.resolve()
    await expect(page).toHaveURL(new RegExp(`/o/${org}/c/`))
    await expect(input).toBeFocused()
    const name = nextChannelName('creation-draft')
    await page.keyboard.insertText(name)
    await expect(input).toHaveValue(name)
    await expect(page.getByRole('button', { name: 'チャンネルを作成' })).toBeEnabled()
  } finally {
    list.resolve()
  }
})

test('capability reconciliation preserves creation focus between selection and text insertion and notice-before-POST discovery keeps one Channel row', async ({ page }) => {
  let socket: WebSocketRoute | undefined
  await page.routeWebSocket('**/api/v1/orgs/*/ws', ws => { ws.connectToServer(); socket = ws })
  const org = await signIn(page)
  const baseline = await createChannel(page, nextChannelName('creation-baseline'))
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()
  const name = nextChannelName('creation-reconcile')
  await page.getByRole('radio', { name: '非公開', exact: true }).check()
  const input = page.getByLabel('チャンネル名')
  const button = page.getByRole('button', { name: 'チャンネルを作成' })
  // fill() focuses/selects first, then inserts text in a separate browser command.
  // Reconcile exactly between those commands, before there is any draft to retain.
  await input.focus()

  const identityPath = `**/api/v1/orgs/${org}/me`
  let identityGate = gate()
  await page.route(identityPath, async route => { await identityGate.promise; await route.continue() })
  let postCount = 0
  const creationGate = gate()
  await page.route(`**/api/v1/orgs/${org}/channels`, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    postCount++
    const response = await route.fetch()
    await creationGate.promise
    await route.fulfill({ response })
  })
  const nav = page.getByRole('navigation', { name: 'チャンネル' })
  const baselineRow = nav.getByRole('button', { name: baseline.name })
  await expect(baselineRow).toBeVisible()
  const before = await baselineRow.boundingBox()
  expect(before).not.toBeNull()
  const permissionHint = 'チャンネルを作成する権限を確認できるまで、作成できません。'
  const hint = nav.getByText(permissionHint, { exact: true })
  await expect(hint).toBeHidden()
  const row = nav.getByRole('button', { name })
  try {
    // Evidence-based invalidation keeps focus, disables submit and blocks Enter.
    try {
      const refreshing = page.waitForRequest(identityPath)
      socket!.send(JSON.stringify({ type: 'members_changed' } satisfies ServerEvent))
      await refreshing
      await expect(input).toBeFocused()
      await page.keyboard.insertText(name)
      await expect(input).toHaveValue(name)
      await expect(button).toBeDisabled()
      await expect(hint).toBeVisible()
      await expect(button).toHaveAccessibleDescription(permissionHint)
      expect(await baselineRow.boundingBox()).toEqual(before)
      await input.press('Enter')
    } finally { identityGate.resolve() }
    await expect(input).toHaveValue(name)
    await expect(page.getByRole('radio', { name: '非公開', exact: true })).toBeChecked()
    await expect(button).toBeEnabled()
    await expect(hint).toBeHidden()
    await expect(button).not.toHaveAttribute('aria-describedby')
    expect(await baselineRow.boundingBox()).toEqual(before)
    expect(postCount).toBe(0)

    // Routine revalidation keeps the button enabled and holds the draft until /me confirms.
    identityGate = gate()
    try {
      const refreshing = page.waitForRequest(identityPath)
      socket!.send(JSON.stringify({ type: 'activity_reset' } satisfies ServerEvent))
      await refreshing
      await expect(button).toBeEnabled()
      await button.click()
      await expect(button).toBeDisabled()
      expect(await baselineRow.boundingBox()).toEqual(before)
      expect(postCount).toBe(0)
    } finally { identityGate.resolve() }

    // The committed mutation is discovered through its notice while its HTTP acknowledgement is held.
    await expect(row).toHaveCount(1)
    expect(postCount).toBe(1)
  } finally { creationGate.resolve() }
  await expect(page.getByRole('heading', { name, exact: true })).toBeVisible()
  await expect(row).toHaveCount(1)
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()
})

test('keeps loaded Messages and the unsent draft visible in error and unavailable states', async ({ page }) => {
  let clientSocket: WebSocketRoute | undefined
  await page.routeWebSocket('**/api/v1/orgs/*/ws', ws => {
    ws.connectToServer()
    clientSocket = ws
  })

  await signIn(page)
  const target = await createChannel(page, nextChannelName('keep-visible'))
  const other = await createChannel(page, nextChannelName('other'))

  const nav = page.getByRole('navigation', { name: 'チャンネル' })
  await nav.getByRole('button', { name: target.name }).click()
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })

  const loadedMessage = `loaded-message-${Date.now()}`
  await sendConfirmedMessage(page, target.id, loadedMessage)

  const unsentDraft = `unsent-draft-${Date.now()}`
  await composer.fill(unsentDraft)

  // Remount Timeline through a Channel switch so the visible Message and draft come from adapter state.
  await reselectChannel(page, other.name, target.name)
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()
  await expect(timeline.getByText(loadedMessage)).toBeVisible()
  await expect(composer).toHaveValue(unsentDraft)

  // 1. Enter `unavailable` (C9 subscription error) while settled Messages and draft are present; recover by reselection.
  const refusal: ServerEvent = { type: 'error', channel_id: target.id, code: 'channel_not_found' }
  clientSocket!.send(JSON.stringify(refusal))

  await expect(timeline.getByRole('alert').filter({ hasText: 'このチャンネルは利用できません' })).toBeVisible()
  await expect(timeline.getByRole('button', { name: 'チャンネル一覧へ', exact: true })).toBeVisible()
  await expect(timeline.getByRole('button', { name: '再試行' })).toHaveCount(0)
  await expect(timeline.getByText(loadedMessage)).toBeVisible()
  await expect(composer).toBeVisible()
  await expect(composer).toHaveValue(unsentDraft)

  await reselectChannel(page, other.name, target.name)
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()
  await expect(timeline.getByRole('alert')).toHaveCount(0)
  await expect(timeline.getByText(loadedMessage)).toBeVisible()
  await expect(composer).toHaveValue(unsentDraft)

  // 2. Drive retryable 503 (`error`) and 404 (`unavailable`) history states without retrying from `unavailable`.
  const existingIds = new Set([target.id, other.id])
  let latestOutcome: 'server_error' | 'not_found' | 'pass' = 'server_error'
  await page.route('**/api/v1/orgs/*/channels/*/*', async route => {
    if (route.request().method() !== 'GET') return route.continue()
    const channelId = /\/channels\/([^/]+)\/(?:messages|timeline)$/.exec(new URL(route.request().url()).pathname)?.[1]
    if (!channelId || existingIds.has(channelId)) return route.continue()
    if (latestOutcome === 'server_error') {
      return route.fulfill({ status: 503, ...errorJson('internal_error') })
    }
    if (latestOutcome === 'not_found') {
      return route.fulfill({ status: 404, ...errorJson('not_found') })
    }
    return route.continue()
  })

  const historyTarget = await createChannel(page, nextChannelName('history-errors'))
  await expect(timeline.getByRole('alert').filter({ hasText: 'メッセージを読み込めませんでした。' })).toBeVisible()

  const confirmedInError = `confirmed-in-error-${Date.now()}`
  await sendConfirmedMessage(page, historyTarget.id, confirmedInError)

  const historyDraft = `history-draft-${Date.now()}`
  await composer.fill(historyDraft)

  // Re-selecting with no established cursor re-fetches `latest` (503 -> `error`); settled Message and draft stay visible.
  await reselectChannel(page, other.name, historyTarget.name)
  await expect(timeline.getByRole('alert').filter({ hasText: 'メッセージを読み込めませんでした。' })).toBeVisible()
  await expect(timeline.getByText(confirmedInError)).toBeVisible()
  await expect(composer).toBeVisible()
  await expect(composer).toHaveValue(historyDraft)

  // 3. `再試行` from retryable `error` fails with HTTP 404 -> `unavailable`; settled Message and draft stay visible.
  latestOutcome = 'not_found'
  await timeline.getByRole('button', { name: '再試行' }).click()
  await expect(timeline.getByRole('alert').filter({ hasText: 'このチャンネルは利用できません' })).toBeVisible()
  await expect(timeline.getByRole('button', { name: 'チャンネル一覧へ', exact: true })).toBeVisible()
  await expect(timeline.getByRole('button', { name: '再試行' })).toHaveCount(0)
  await expect(timeline.getByRole('alert').filter({ hasText: 'メッセージを読み込めませんでした。' })).toHaveCount(0)
  await expect(timeline.getByText(confirmedInError)).toBeVisible()
  await expect(composer).toBeVisible()
  await expect(composer).toHaveValue(historyDraft)

  // 4. Recovery from `unavailable` via Channel reselection succeeds against the real server and clears the alert.
  latestOutcome = 'pass'
  await reselectChannel(page, other.name, historyTarget.name)
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()
  await expect(timeline.getByRole('alert')).toHaveCount(0)
  await expect(timeline.getByText(confirmedInError)).toBeVisible()
  await expect(composer).toHaveValue(historyDraft)
})

test('disables the Composer when the Channel is unavailable', async ({ page }) => {
  let clientSocket: WebSocketRoute | undefined
  await page.routeWebSocket('**/api/v1/orgs/*/ws', ws => {
    ws.connectToServer()
    clientSocket = ws
  })

  await signIn(page)
  const target = await createChannel(page, nextChannelName('composer-disabled'))
  const other = await createChannel(page, nextChannelName('composer-other'))
  await page.getByRole('navigation', { name: 'チャンネル' }).getByRole('button', { name: target.name }).click()
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })

  await composer.fill('non-empty draft')
  await expect(composer).toBeEnabled()
  await expect(sendButton).toBeEnabled()

  const refusal: ServerEvent = { type: 'error', channel_id: target.id, code: 'channel_not_found' }
  clientSocket!.send(JSON.stringify(refusal))

  await expect(timeline.getByRole('alert').filter({ hasText: 'このチャンネルは利用できません' })).toBeVisible()
  await expect(composer).toBeDisabled()
  await expect(sendButton).toBeDisabled()

  // Reselecting recovers the unavailable Channel and re-enables the Composer.
  await reselectChannel(page, other.name, target.name)
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()
  await expect(timeline.getByRole('alert')).toHaveCount(0)
  await expect(composer).toBeEnabled()
  await expect(sendButton).toBeEnabled()

  // Retryable `error` keeps the Composer enabled, and `再試行` from `error` clears it.
  const existingIds = new Set([target.id, other.id])
  let failHistory = true
  await page.route('**/api/v1/orgs/*/channels/*/*', async route => {
    const channelId = /\/channels\/([^/]+)\/(?:messages|timeline)$/.exec(new URL(route.request().url()).pathname)?.[1]
    if (route.request().method() === 'GET' && channelId && !existingIds.has(channelId) && failHistory) {
      return route.fulfill({ status: 503, ...errorJson('internal_error') })
    }
    return route.continue()
  })

  await createChannel(page, nextChannelName('composer-retryable'))
  await expect(timeline.getByRole('alert').filter({ hasText: 'メッセージを読み込めませんでした。' })).toBeVisible()
  await composer.fill('draft during retryable error')
  await expect(composer).toBeEnabled()
  await expect(sendButton).toBeEnabled()

  failHistory = false
  await timeline.getByRole('button', { name: '再試行' }).click()
  await expect(timeline.getByRole('alert')).toHaveCount(0)
  await expect(composer).toBeEnabled()
  await expect(sendButton).toBeEnabled()
})

test('shows 編集して送り直す on a definite failed send and restores the text into the Composer', async ({ page }) => {
  await signIn(page)
  const target = await createChannel(page, nextChannelName('definite-send-fail'))

  let refuseNext = true
  await page.route(`**/api/v1/orgs/*/channels/${target.id}/messages`, async route => {
    if (route.request().method() === 'POST' && refuseNext) {
      refuseNext = false
      return route.fulfill({ status: 400, ...errorJson('invalid_input') })
    }
    return route.continue()
  })

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })

  const body = `refused-send-${Date.now()}`
  await composer.fill(body)
  await sendButton.click()

  await expect(composer).toHaveValue('')
  await expect(timeline.getByRole('alert').filter({ hasText: '送信できませんでした。' })).toBeVisible()
  const editButton = timeline.getByRole('button', { name: '編集して送り直す', exact: true })
  await expect(editButton).toBeVisible()
  await expect(timeline.getByRole('button', { name: '再送する', exact: true })).toHaveCount(0)

  await editButton.click()
  await expect(composer).toHaveValue(body)
  await expect(editButton).toHaveCount(0)
  await expect(timeline.getByRole('alert')).toHaveCount(0)

  await submitConfirmedMessage(page, target.id, sendButton)
  await expect(timeline.getByText('送信中…')).toHaveCount(0)
  await expect(composer).toHaveValue('')
  await expect(timeline.getByText(body)).toBeVisible()
  await expect(timeline.getByRole('alert')).toHaveCount(0)
})

test('shows 再送する on an unknown send outcome and resends with the same client_message_id', async ({ page }) => {
  await signIn(page)
  const target = await createChannel(page, nextChannelName('unknown-send-retry'))

  const sentRequests: SendMessageRequest[] = []
  await page.route(`**/api/v1/orgs/*/channels/${target.id}/messages`, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    const payload = route.request().postDataJSON() as SendMessageRequest
    sentRequests.push(payload)
    if (sentRequests.length === 1) {
      return route.abort('failed')
    }
    if (sentRequests.length === 2) {
      return route.fulfill({ status: 503, ...errorJson('service_unavailable') })
    }
    return route.continue()
  })

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })
  const resendButton = timeline.getByRole('button', { name: '再送する', exact: true })

  const body = `idempotent-retry-${Date.now()}`
  await composer.fill(body)
  await sendButton.click()

  // Attempt 1 aborted (network error): unknown outcome offers 再送する, never 編集して送り直す.
  await expect(timeline.getByRole('alert').filter({ hasText: '送信を確認できませんでした。' })).toBeVisible()
  await expect(resendButton).toBeVisible()
  await expect(timeline.getByRole('button', { name: '編集して送り直す', exact: true })).toHaveCount(0)
  expect(sentRequests).toHaveLength(1)
  expect(sentRequests[0].body).toBe(body)
  expect(sentRequests[0].client_message_id).toMatch(uuidPattern)

  // Attempt 2 returns 503: still unknown, reuses the exact same client_message_id.
  await resendButton.click()
  await expect.poll(() => sentRequests.length).toBe(2)
  expect(sentRequests[1].client_message_id).toBe(sentRequests[0].client_message_id)
  expect(sentRequests[1].body).toBe(body)
  await expect(resendButton).toBeVisible()
  await expect(timeline.getByRole('button', { name: '編集して送り直す', exact: true })).toHaveCount(0)

  // Attempt 3 reaches the real server with the same client_message_id and settles the Message.
  const confirmedRes = page.waitForResponse(
    res => res.url().endsWith(`/channels/${target.id}/messages`) && res.request().method() === 'POST',
  )
  await resendButton.click()
  const response = await confirmedRes
  expect(response.status()).toBe(201)
  const confirmed = (await secretSafe(() => response.json())) as Message

  expect(sentRequests).toHaveLength(3)
  expect(sentRequests[2].client_message_id).toBe(sentRequests[0].client_message_id)
  expect(confirmed.client_message_id).toBe(sentRequests[0].client_message_id)

  await expect(resendButton).toHaveCount(0)
  await expect(timeline.getByRole('alert')).toHaveCount(0)
  await expect(timeline.getByText(body)).toBeVisible()
})

test('shows the loadOlder error on failure and clears it on a successful retry', async ({ page }) => {
  const orgId = await signIn(page)

  // Seed 101 Messages so `latest` returns 52..101 (has_more: true) and the first older page
  // returns 2..51 with `has_more: true`, keeping the loadOlder section mounted after retry.
  const channelReq: CreateChannelRequest = { name: nextChannelName('load-older'), visibility: 'public' }
  const channelRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${orgId}/channels`, { data: channelReq }))
  expect(channelRes.status()).toBe(201)
  const target = (await secretSafe(() => channelRes.json())) as Channel

  for (let i = 1; i <= 101; i++) {
    const msgReq: SendMessageRequest = {
      client_message_id: randomUUID(),
      body: `paged-msg-${String(i).padStart(3, '0')}`,
    }
    const msgRes = await secretSafe(() => page.request.post(`/api/v1/orgs/${orgId}/channels/${target.id}/messages`, { data: msgReq }))
    expect(msgRes.status()).toBe(201)
  }

  await page.reload()
  await expect(page.getByText('Acme / Alice さん')).toBeVisible()
  await page.getByRole('navigation', { name: 'チャンネル' }).getByRole('button', { name: target.name }).click()

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const loadOlderButton = timeline.getByRole('button', { name: '以前のメッセージを読み込む' })
  const olderErrorAlert = timeline.getByRole('alert').filter({ hasText: '以前のメッセージを読み込めませんでした。' })

  await expect(timeline.getByText('paged-msg-101')).toBeVisible()
  await expect(timeline.getByText('paged-msg-051')).toHaveCount(0)
  await expect(loadOlderButton).toBeVisible()
  await expect(olderErrorAlert).toHaveCount(0)

  let failBeforeOnce = true
  await page.route(`**/api/v1/orgs/*/channels/${target.id}/*`, async route => {
    const url = new URL(route.request().url())
    if (
      route.request().method() === 'GET' &&
      (url.searchParams.has('before_seq') || url.searchParams.has('before_position')) &&
      failBeforeOnce
    ) {
      failBeforeOnce = false
      return route.fulfill({ status: 503, ...errorJson('internal_error') })
    }
    return route.continue()
  })

  await loadOlderButton.click()
  await expect(olderErrorAlert).toBeVisible()
  await expect(timeline.getByText('paged-msg-051')).toHaveCount(0)
  await expect(loadOlderButton).toBeEnabled()

  await loadOlderButton.click()
  await expect(timeline.getByText('paged-msg-051')).toBeVisible()
  await expect(loadOlderButton).toBeVisible()
  await expect(olderErrorAlert).toHaveCount(0)
})

test('shows Composer validation error and keeps the draft when body exceeds 4000 characters', async ({ page }) => {
  await signIn(page)
  await createChannel(page, nextChannelName('composer-validation'))

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })

  const oversized = 'あ'.repeat(4001)
  await composer.fill(oversized)
  await sendButton.click()

  await expect(timeline.getByRole('alert').filter({ hasText: 'メッセージは4000文字以内にしてください。' })).toBeVisible()
  await expect(composer).toHaveValue(oversized)
})

test('single-Channel C9 チャンネル一覧へ focuses the empty list and re-grant permits one explicit retry at 1280, 768 and 375px', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000)
  const orgId = await signIn(page)
  const base = `/api/v1/orgs/${orgId}`

  const channelReq: CreateChannelRequest = { name: nextChannelName('c9-single'), visibility: 'private' }
  const channelRes = await secretSafe(() => page.request.post(`${base}/channels`, { data: channelReq }))
  expect(channelRes.status()).toBe(201)
  const singleChannel = (await secretSafe(() => channelRes.json())) as Channel

  const guestEmail = `c9-single-${randomUUID()}@example.invalid`
  const guestPassword = 'correct horse guest c9'
  const inviteReq: CreateInviteRequest = { email: guestEmail, role: 'guest' }
  const inviteRes = await secretSafe(() => page.request.post(`${base}/invites`, { data: inviteReq }))
  expect(inviteRes.ok()).toBe(true)
  const invite = (await secretSafe(() => inviteRes.json())) as InviteResponse

  const guestContext = await browser.newContext()
  try {
    const acceptReq: AcceptInviteRequest = {
      token: invite.token,
      email: guestEmail,
      name: 'C9 Single Guest',
      password: guestPassword,
    }
    const acceptRes = await secretSafe(() => guestContext.request.post(`${base}/invites/accept`, { data: acceptReq }))
    expect(acceptRes.ok()).toBe(true)
    const guestIdentity = (await secretSafe(() => acceptRes.json())) as Identity
    const guestMemberId = guestIdentity.member.id

    const grantGuest = async () => {
      const addReq: AddChannelMemberRequest = { member_id: guestMemberId }
      const addRes = await secretSafe(() => page.request.post(`${base}/channels/${singleChannel.id}/members`, { data: addReq }))
      expect(addRes.ok()).toBe(true)
    }
    const revokeGuest = async () => {
      const delRes = await secretSafe(() => page.request.delete(`${base}/channels/${singleChannel.id}/members/${guestMemberId}`))
      expect(delRes.ok()).toBe(true)
    }

    await grantGuest()
    const loginRes = await secretSafe(() => guestContext.request.post('/api/v1/session', {
      data: { email: guestEmail, password: guestPassword },
    }))
    expect(loginRes.ok()).toBe(true)

    const guestPage = await guestContext.newPage()
    let subscribeAttempts = 0
    await guestPage.routeWebSocket('**/api/v1/orgs/*/ws', ws => {
      const server = ws.connectToServer()
      ws.onMessage(raw => {
        const message = JSON.parse(String(raw)) as ClientMessage
        if (message.type === 'subscribe' && message.channel_id === singleChannel.id) {
          subscribeAttempts++
        }
        server.send(raw)
      })
    })

    const nav = guestPage.getByRole('navigation', { name: 'チャンネル' })
    const channelNavById = guestPage.locator('#channel-content')
    const channelListHeading = guestPage.locator('#channel-list-heading')
    const channelRows = channelNavById.locator('.channel-list > li[data-channel-id]')
    const singleChannelButton = channelNavById.locator(
      `li[data-channel-id="${singleChannel.id}"] .ui-list-row-group:not(.ui-list-row-group--topic) > button.ui-list-row`,
    )
    const timeline = guestPage.getByRole('region', { name: 'タイムライン' })
    const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
    const goToListButton = timeline.getByRole('button', { name: 'チャンネル一覧へ', exact: true })
    const c9Alert = timeline.getByRole('alert').filter({ hasText: 'このチャンネルは利用できません' })

    for (const width of [1280, 768, 375] as const) {
      await guestPage.setViewportSize({ width, height: 800 })
      await guestPage.goto(`/o/${orgId}/c/${singleChannel.id}`)
      await expect(guestPage.getByText('リアルタイム接続済み')).toBeVisible()
      await expect(composer).toBeEnabled()

      expect(await channelNavById.getAttribute('aria-labelledby')).toBe('channel-list-heading')
      expect(await channelNavById.getAttribute('aria-label')).toBeNull()
      await expect(channelRows).toHaveCount(1)
      await expect(singleChannelButton).toHaveCount(1)

      if (width === 1280) {
        await expect(nav).toBeVisible()
        await expect(channelListHeading).toBeVisible()
      } else {
        await expect(nav).toBeHidden()
        await expect(channelListHeading).toBeHidden()
      }

      const initialHistoryLen = await guestPage.evaluate(() => history.length)

      // Revoke Guest grant: real server sends channel_access_lost -> C9 terminal state
      await revokeGuest()
      await expect(c9Alert).toBeVisible()
      await expect(timeline.getByRole('button', { name: '再試行' })).toHaveCount(0)
      await expect(goToListButton).toBeVisible()
      await expect(composer).toBeDisabled()

      const beforeRecovery = subscribeAttempts
      // A9 removes the revoked row immediately; C9 keeps the open timeline terminal.
      // Conservative server epoch retirement may discard a transition notice; O5 still converges within one period.
      await expect(singleChannelButton).toHaveCount(0, { timeout: 35_000 })
      // Keep the phone's single upward transition for the visible-heading path below.
      if (width >= 600) {
        await channelListHeading.evaluate(el => {
          el.setAttribute('aria-hidden', 'true')
        })
        await goToListButton.click()
        await expect(channelListHeading).toHaveAttribute('aria-hidden', 'true')
        await expect(channelListHeading).not.toBeFocused()
        await channelListHeading.evaluate(el => {
          el.removeAttribute('aria-hidden')
        })
      }
      if (width === 768) {
        await guestPage.keyboard.press('Escape')
        await expect(nav).toBeHidden()
      }

      const lenBeforeList = await guestPage.evaluate(() => history.length)
      await goToListButton.click()
      await expect(nav).toBeVisible()
      await expect(nav.locator('.channel-list button')).toHaveCount(0)
      await expect(channelListHeading).toBeVisible()
      await expect(channelListHeading).toBeFocused()
      expect(await guestPage.evaluate(() => history.length)).toBe(lenBeforeList)
      expect(await guestPage.evaluate(() => history.length)).toBe(initialHistoryLen)

      if (width < 600) {
        await expect(guestPage).toHaveURL(`/o/${orgId}`)
        await expect(guestPage.locator('.workspace')).toHaveAttribute('data-mobile-level', 'channels')
        await expect(timeline).toBeHidden()
      } else {
        await expect(guestPage).toHaveURL(`/o/${orgId}/c/${singleChannel.id}`)
        await expect(guestPage.locator('.workspace')).toHaveAttribute(
          'data-drawer-open',
          width < 960 ? 'true' : 'false',
        )
      }

      // A9 leaves no denied row to reselect; neither list recovery nor notices retry C9.
      await guestPage.waitForTimeout(300)
      expect(subscribeAttempts).toBe(beforeRecovery)

      // Re-granting does not auto-retry C9; reselecting the same single Channel recovers with one retry
      await grantGuest()
      await expect(channelRows).toHaveCount(1)
      await expect(singleChannelButton).toHaveCount(1)
      await guestPage.waitForTimeout(300)
      expect(subscribeAttempts).toBe(beforeRecovery)
      if (width >= 600) {
        await expect(composer).toBeDisabled()
      } else {
        await expect(timeline).toBeHidden()
      }

      const lenBeforeRecover = await guestPage.evaluate(() => history.length)
      await singleChannelButton.click()
      await expect.poll(() => subscribeAttempts).toBe(beforeRecovery + 1)
      await expect(guestPage.getByText('リアルタイム接続済み')).toBeVisible()
      await expect(c9Alert).toHaveCount(0)
      await expect(composer).toBeEnabled()
      await expect(guestPage).toHaveURL(`/o/${orgId}/c/${singleChannel.id}`)
      expect(await guestPage.evaluate(() => history.length)).toBe(
        width < 600 ? lenBeforeRecover + 1 : lenBeforeRecover,
      )

      // Reselecting while ready adds neither a retry nor a History entry
      if (width === 768) {
        await guestPage.getByRole('button', { name: 'チャンネル一覧', exact: true }).click()
        await expect(nav).toBeVisible()
      }
      if (width >= 600) {
        const readyLen = await guestPage.evaluate(() => history.length)
        await singleChannelButton.click()
        await guestPage.waitForTimeout(200)
        expect(subscribeAttempts).toBe(beforeRecovery + 1)
        expect(await guestPage.evaluate(() => history.length)).toBe(readyLen)
      }
    }
    await guestPage.goto('about:blank')
  } finally {
    await guestContext.close()
  }
})

test('confirms before replacing a non-empty Composer draft on 編集して送り直す (置き換える / キャンセル)', async ({
  page,
}) => {
  await signIn(page)
  const target = await createChannel(page, nextChannelName('draft-replace-confirm'))

  let refuseNext = true
  await page.route(`**/api/v1/orgs/*/channels/${target.id}/messages`, async route => {
    if (route.request().method() === 'POST' && refuseNext) {
      refuseNext = false
      return route.fulfill({ status: 400, ...errorJson('invalid_input') })
    }
    return route.continue()
  })

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })
  const editButton = timeline.getByRole('button', { name: '編集して送り直す', exact: true })

  const refusedBody = `refused-body-${Date.now()}`
  await composer.fill(refusedBody)
  await sendButton.click()

  await expect(editButton).toBeVisible()
  await expect(composer).toHaveValue('')

  const currentDraft = `existing-draft-${Date.now()}`
  await composer.fill(currentDraft)

  // 1. Clicking 編集して送り直す with a non-empty draft opens the confirmation dialog; キャンセル keeps both
  await editButton.click()
  const dialog = page.getByRole('dialog', { name: '入力中の下書きを置き換えますか？' })
  await expect(dialog).toBeVisible()
  await expect(dialog.getByRole('button', { name: '置き換える', exact: true })).toBeVisible()
  await expect(dialog.getByRole('button', { name: 'キャンセル', exact: true })).toBeVisible()

  await dialog.getByRole('button', { name: 'キャンセル', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(composer).toHaveValue(currentDraft)
  await expect(editButton).toBeVisible()
  await expect(timeline.getByText(refusedBody)).toBeVisible()

  // 2. Clicking 置き換える replaces the draft with the refused Message, removes the failed row and focuses the Composer
  await editButton.click()
  await expect(dialog).toBeVisible()
  await dialog.getByRole('button', { name: '置き換える', exact: true }).click()

  await expect(dialog).toHaveCount(0)
  await expect(composer).toHaveValue(refusedBody)
  await expect(composer).toBeFocused()
  await expect(editButton).toHaveCount(0)

  await submitConfirmedMessage(page, target.id, sendButton)
  await expect(timeline.getByText(refusedBody)).toBeVisible()
  await expect(composer).toHaveValue('')
})

test('discards failed sends via 破棄, focuses Composer when active, and hides resend/edit when target is unavailable', async ({
  page,
}) => {
  let clientSocket: WebSocketRoute | undefined
  await page.routeWebSocket('**/api/v1/orgs/*/ws', ws => {
    ws.connectToServer()
    clientSocket = ws
  })

  await signIn(page)
  const target = await createChannel(page, nextChannelName('discard-failed'))
  await expect(page.getByText('リアルタイム接続済み')).toBeVisible()

  let postMode: 'abort' | 'refuse' | 'pass' = 'abort'
  await page.route(`**/api/v1/orgs/*/channels/${target.id}/messages`, async route => {
    if (route.request().method() !== 'POST') return route.continue()
    if (postMode === 'abort') return route.abort('failed')
    if (postMode === 'refuse') return route.fulfill({ status: 400, ...errorJson('invalid_input') })
    return route.continue()
  })

  const timeline = page.getByRole('region', { name: 'タイムライン' })
  const composer = timeline.getByRole('textbox', { name: 'メッセージ' })
  const sendButton = timeline.getByRole('button', { name: '送信' })
  const discardButtons = timeline.getByRole('button', { name: '破棄', exact: true })

  // 1. Active Channel: 破棄 removes the failed Message and moves focus to the Composer
  const firstFailed = `discard-active-${Date.now()}`
  await composer.fill(firstFailed)
  await sendButton.click()
  await expect(timeline.getByRole('alert').filter({ hasText: '送信を確認できませんでした。' })).toBeVisible()
  await expect(discardButtons).toHaveCount(1)

  await discardButtons.click()
  await expect(discardButtons).toHaveCount(0)
  await expect(timeline.getByText(firstFailed)).toHaveCount(0)
  await expect(timeline.getByRole('alert')).toHaveCount(0)
  await expect(composer).toBeFocused()

  // 2. Target unavailable (C9): hides 再送する and 編集して送り直す while keeping failed text and 破棄
  const unknownFailed = `discard-c9-unknown-${Date.now()}`
  await composer.fill(unknownFailed)
  await sendButton.click()
  await expect(timeline.getByRole('button', { name: '再送する', exact: true })).toBeVisible()

  postMode = 'refuse'
  const refusedFailed = `discard-c9-refused-${Date.now()}`
  await composer.fill(refusedFailed)
  await sendButton.click()
  await expect(timeline.getByRole('button', { name: '編集して送り直す', exact: true })).toBeVisible()
  await expect(discardButtons).toHaveCount(2)

  const refusal: ServerEvent = { type: 'error', channel_id: target.id, code: 'channel_not_found' }
  clientSocket!.send(JSON.stringify(refusal))

  await expect(timeline.getByRole('alert').filter({ hasText: 'このチャンネルは利用できません' })).toBeVisible()
  await expect(timeline.getByRole('button', { name: '再送する', exact: true })).toHaveCount(0)
  await expect(timeline.getByRole('button', { name: '編集して送り直す', exact: true })).toHaveCount(0)
  await expect(timeline.getByText(unknownFailed)).toBeVisible()
  await expect(timeline.getByText(refusedFailed)).toBeVisible()
  await expect(discardButtons).toHaveCount(2)

  await discardButtons.first().click()
  await expect(discardButtons).toHaveCount(1)
  await expect(timeline.getByText(unknownFailed)).toHaveCount(0)
  await expect(timeline.getByText(refusedFailed)).toBeVisible()

  await discardButtons.first().click()
  await expect(discardButtons).toHaveCount(0)
  await expect(timeline.getByText(refusedFailed)).toHaveCount(0)
})
