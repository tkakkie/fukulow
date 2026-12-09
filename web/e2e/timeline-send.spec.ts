import { expect, test, type APIRequestContext, type Locator, type Page, type WebSocketRoute } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

type Message = components['schemas']['Message']
type ServerEvent = components['schemas']['ServerEvent']

function gate<T = void>() {
  let release!: (value: T) => void
  const held = new Promise<T>(resolve => { release = resolve })
  return { held, release }
}

const frames = (page: Page) => page.evaluate(() => new Promise<void>(resolve =>
  requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
const distance = (scroll: Locator) => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
const canonical = (scroll: Locator, message: Message) => scroll.locator(`[data-message-id="${message.id}"][data-confirmed-seq]`)

async function post(request: APIRequestContext, path: string, body: string, replyTo?: string) {
  const response = await secretSafe(() => request.post(path, {
    data: { body, client_message_id: crypto.randomUUID(), reply_to: replyTo },
  }))
  expect(response.status()).toBe(201)
  return secretSafe(() => response.json()) as Promise<Message>
}

async function seed(request: APIRequestContext, path: string, count: number, replyTo?: string) {
  for (let i = 0; i < count; i += 8) {
    await Promise.all(Array.from({ length: Math.min(8, count - i) }, (_, n) =>
      post(request, path, `History ${i + n}\n${'Visible context\n'.repeat(4)}`, replyTo)))
  }
}

async function wheelUp(page: Page, scroll: Locator) {
  await scroll.hover()
  const before = await scroll.evaluate(el => el.scrollTop)
  await page.mouse.wheel(0, -320)
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeLessThan(before)
  await frames(page)
}

const readAnchor = (scroll: Locator) => scroll.evaluate(container => {
  const top = container.getBoundingClientRect().top
  const row = [...container.querySelectorAll('[data-confirmed-seq]')]
    .find(element => element.getBoundingClientRect().bottom > top)
  return row && { id: row.getAttribute('data-message-id'), offset: row.getBoundingClientRect().top - top }
})

async function submit(scope: Locator, body: string) {
  await scope.getByRole('textbox', { name: 'メッセージ', exact: true }).fill(body)
  await scope.getByRole('button', { name: '送信', exact: true }).click()
}

async function holdEcho(page: Page, org: string, channel: string, body: string) {
  const intercepted = gate()
  const suffix: Parameters<WebSocketRoute['send']>[0][] = []
  let forward: WebSocketRoute | undefined
  let released = false
  await page.routeWebSocket(url => url.pathname === `/api/v1/orgs/${org}/ws`, client => {
    const server = client.connectToServer()
    server.onMessage(frame => {
      const event = JSON.parse(String(frame)) as ServerEvent
      if (!released && (forward === client || (event.type === 'message' && event.kind === 'create' &&
        event.message.channel_id === channel && event.message.body === body))) {
        forward = client
        suffix.push(frame)
        intercepted.release()
      } else client.send(frame)
    })
  })
  return {
    intercepted: intercepted.held,
    release() {
      released = true
      for (const frame of suffix.splice(0)) forward?.send(frame)
    },
  }
}

async function holdPost(page: Page, path: string, body: string, outcome: 'success' | 'network' = 'success') {
  const committed = gate<Message>()
  const release = gate()
  await page.route(url => url.pathname === path, async route => {
    if (route.request().method() !== 'POST' || route.request().postDataJSON().body !== body) return route.continue()
    const response = await secretSafe(() => route.fetch())
    expect(response.status()).toBe(201)
    committed.release(await secretSafe(() => response.json()) as Message)
    await release.held
    if (outcome === 'network') await route.abort('failed')
    else await route.fulfill({ response })
  })
  return { committed: committed.held, release: release.release }
}

for (const order of ['echo first', 'HTTP first', 'switch before HTTP'] as const) {
  test(`late send proof preserves the user anchor with ${order}`, async ({ page }) => {
    const org = await signInOwner(page.request)
    const a = await createChannel(page.request, org, `send-a-${crypto.randomUUID().slice(0, 8)}`)
    const b = order === 'switch before HTTP'
      ? await createChannel(page.request, org, `send-b-${crypto.randomUUID().slice(0, 8)}`) : undefined
    const path = `/api/v1/orgs/${org}/channels/${a.id}/messages`
    const body = 'Own send with a withheld proof'
    await seed(page.request, path, 28)
    if (b) await seed(page.request, `/api/v1/orgs/${org}/channels/${b.id}/messages`, 28)
    const postGate = await holdPost(page, path, body)
    const echo = order === 'HTTP first' ? await holdEcho(page, org, a.id, body) : undefined
    const http = () => page.waitForResponse(response => response.request().method() === 'POST' &&
      new URL(response.url()).pathname === path)
    try {
      await page.goto(`/o/${org}/c/${a.id}`)
      await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
      const main = page.locator('#main-content')
      const scroll = main.locator('.timeline-scroll')
      await expect.poll(() => distance(scroll)).toBeLessThanOrEqual(1)
      await wheelUp(page, scroll)
      await submit(main, body)
      const message = await postGate.committed
      if (echo) {
        await echo.intercepted
        const response = http()
        postGate.release()
        await (await response).finished()
      }
      await expect(canonical(scroll, message)).toBeInViewport()
      await expect.poll(() => distance(scroll)).toBeLessThanOrEqual(1)
      if (b) {
        await page.locator('#channel-content button').filter({ hasText: b.name }).first().click()
        await expect.poll(() => distance(scroll)).toBeLessThanOrEqual(1)
        await expect(main.getByRole('heading', { name: new RegExp(b.name) })).toBeVisible()
      }
      await wheelUp(page, scroll)
      const anchor = await readAnchor(scroll)
      expect(anchor).toBeDefined()
      if (echo) {
        const marker = await post(page.request, path, 'Arrival after the held echo')
        echo.release()
        // This arrival follows the buffered echo on the same Channel.
        await expect(canonical(scroll, marker)).toHaveCount(1)
        await expect(canonical(scroll, message)).toHaveCount(1)
      } else {
        const response = http()
        postGate.release()
        await (await response).finished()
      }
      await frames(page)
      expect(await readAnchor(scroll)).toEqual(anchor)
      expect(await distance(scroll)).toBeGreaterThan(64)
    } finally {
      postGate.release()
      echo?.release()
    }
  })
}

test.use({ launchOptions: {
  ignoreDefaultArgs: ['--hide-scrollbars'], args: ['--disable-features=OverlayScrollbar'],
} })

for (const intent of ['none', 'wheel', 'gutter'] as const) {
    test(`unknown send echo respects Search viewport intent with ${intent}`, async ({ page }) => {
      test.skip(intent === 'gutter' && process.platform !== 'linux', 'Classic scrollbar input requires Linux Chromium')
      const org = await signInOwner(page.request)
      const channel = await createChannel(page.request, org, `search-send-${crypto.randomUUID().slice(0, 8)}`)
      const path = `/api/v1/orgs/${org}/channels/${channel.id}/messages`
      const keyword = `origin${crypto.randomUUID().replaceAll('-', '')}`
      await seed(page.request, path, 14)
      const hit = await post(page.request, path, keyword)
      await seed(page.request, path, 60)
      const body = 'Send from Search with an unknown outcome'
      const postGate = await holdPost(page, path, body, 'network')
      const echo = await holdEcho(page, org, channel.id, body)
      const main = page.locator('#main-content')
      const scroll = main.locator('.timeline-scroll')
      const match = main.locator('.ui-message-row--search-match')
      const latest = main.getByRole('button', { name: '最新のメッセージへ', exact: true })
      let pointerDown = false
      try {
        await page.goto(`/o/${org}/c/${channel.id}`)
        await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
        const search = main.getByRole('search', { name: 'メッセージを検索' })
        await search.getByRole('searchbox').fill(keyword)
        await search.getByRole('button', { name: '検索', exact: true }).click()
        await main.getByRole('list', { name: '検索結果一覧' }).getByRole('button', { name: new RegExp(keyword) }).click()
        await expect(match).toBeInViewport()
        await expect(canonical(scroll, hit)).toBeAttached()
        await submit(main, body)
        const message = await postGate.committed
        await echo.intercepted
        const failedPost = page.waitForEvent('requestfailed', request =>
          request.method() === 'POST' && new URL(request.url()).pathname === path)
        postGate.release()
        await failedPost
        await frames(page)
        if (intent === 'wheel') {
          await scroll.hover()
          const before = await scroll.evaluate(el => el.scrollTop)
          await page.mouse.wheel(0, 180)
          await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(before)
          await frames(page)
        }
        if (intent === 'gutter') {
          // Test the real native thumb. Confirmation arrives while held and before any motion.
          const gutter = await scroll.evaluate(node => {
            const el = node as HTMLElement
            const style = getComputedStyle(el)
            const width = el.offsetWidth - el.clientWidth - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
            const rect = el.getBoundingClientRect()
            const track = el.clientHeight
            const thumb = track * track / el.scrollHeight
            return { width, x: rect.left + el.clientLeft + el.clientWidth + width / 2,
              y: rect.top + el.clientTop + el.scrollTop / (el.scrollHeight - track) * (track - thumb) + thumb / 2 }
          })
          expect(gutter.width).toBeGreaterThan(0)
          const before = await scroll.evaluate(el => el.scrollTop)
          await page.mouse.move(gutter.x, gutter.y)
          await page.mouse.down()
          pointerDown = true
          expect(await scroll.evaluate(el => el.scrollTop)).toBe(before)
        }
        const anchor = await readAnchor(scroll)
        echo.release()
        await expect(main.getByText('送信を確認できませんでした。', { exact: true })).toHaveCount(0)
        if (intent === 'none') {
          await expect(match).toHaveCount(0)
          await expect(canonical(scroll, message)).toBeInViewport()
          await expect.poll(() => distance(scroll)).toBeLessThanOrEqual(1)
        } else {
          await expect(latest).toBeVisible()
          await frames(page)
          expect(await readAnchor(scroll)).toEqual(anchor)
          if (pointerDown) {
            const before = await scroll.evaluate(el => el.scrollTop)
            await page.mouse.move(await scroll.evaluate(el => el.getBoundingClientRect().right - 5),
              await scroll.evaluate(el => el.getBoundingClientRect().bottom - 25), { steps: 6 })
            await page.mouse.up()
            pointerDown = false
            await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(before)
          }
          await latest.click()
          await expect(match).toHaveCount(0)
          await expect(canonical(scroll, message)).toBeInViewport()
        }
      } finally {
        if (pointerDown && !page.isClosed()) await page.mouse.up()
        postGate.release()
        echo.release()
      }
    })
}

test('a confirmed Reply keeps its place in a full caught-up chain', async ({ page }) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `reply-send-${crypto.randomUUID().slice(0, 8)}`)
  const path = `/api/v1/orgs/${org}/channels/${channel.id}/messages`
  const root = await post(page.request, path, 'Reply root')
  await seed(page.request, path, 199, root.id)
  const body = 'Confirmed Reply at the cap'
  const postGate = await holdPost(page, path, body)
  try {
    await page.goto(`/o/${org}/c/${channel.id}?panel=reply:${root.id}`)
    await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
    const panel = page.locator('#panel-content')
    const scroll = panel.locator('.reply-panel__scroll')
    const more = panel.getByRole('button', { name: 'さらに返信を読み込む', exact: true })
    for (let i = 0; i < 3; i++) await more.click()
    await expect(more).toHaveCount(0)
    await expect(panel.getByRole('textbox', { name: 'メッセージ', exact: true })).toBeEnabled()
    await scroll.hover()
    await page.mouse.wheel(0, 20000)
    await expect.poll(() => distance(scroll)).toBeLessThanOrEqual(1)
    await wheelUp(page, scroll)
    await submit(panel, body)
    const message = await postGate.committed
    await expect(scroll.locator(`[data-message-id="${message.id}"] .ui-message-row`)).toBeInViewport()
    await expect.poll(() => distance(scroll)).toBeLessThanOrEqual(1)
    await expect(more).toHaveCount(0)
  } finally { postGate.release() }
})
