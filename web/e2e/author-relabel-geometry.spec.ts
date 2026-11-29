import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

async function createMemberWithName(
  ownerRequest: APIRequestContext,
  browser: Browser,
  org: string,
  name: string,
) {
  const email = `relabel-geom-${crypto.randomUUID()}@example.invalid`
  const password = 'Relabel geometry test password'
  const invitation = await secretSafe(() =>
    ownerRequest.post(`/api/v1/orgs/${org}/invites`, { data: { email, role: 'member' } }),
  )
  expect(invitation.ok()).toBe(true)
  const invite = (await secretSafe(() => invitation.json())) as { token: string }

  const context = await browser.newContext()
  try {
    const accepted = await secretSafe(() =>
      context.request.post(`/api/v1/orgs/${org}/invites/accept`, {
        data: { token: invite.token, email, name, password },
      }),
    )
    expect(accepted.ok()).toBe(true)
    const identity = (await secretSafe(() => accepted.json())) as components['schemas']['Identity']

    const login = await secretSafe(() =>
      context.request.post('/api/v1/session', { data: { email, password } }),
    )
    expect(login.ok()).toBe(true)

    return { context, memberId: identity.member.id }
  } catch (err) {
    await context.close()
    throw err
  }
}

async function postMessage(
  request: APIRequestContext,
  org: string,
  channelId: string,
  body: string,
): Promise<components['schemas']['Message']> {
  const res = await secretSafe(() =>
    request.post(`/api/v1/orgs/${org}/channels/${channelId}/messages`, {
      data: { client_message_id: crypto.randomUUID(), body },
    }),
  )
  expect(res.ok()).toBe(true)
  return (await secretSafe(() => res.json())) as components['schemas']['Message']
}

async function flushAnimationFrames(page: Page): Promise<void> {
  await page.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
}

test.use({ hasTouch: true })

test('narrow-width sender relabel from メンバー to a long deactivated name causes no header wrap or body shift', async ({
  page,
  browser,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `relabel-geom-${crypto.randomUUID().slice(0, 8)}`)
  const longName = 'とても長い表示名のメンバー太郎さんテスト用'
  const author = await createMemberWithName(page.request, browser, org, longName)
  let msg: components['schemas']['Message']
  try {
    msg = await postMessage(author.context.request, org, channel.id, '本文の位置がずれないことを確認するメッセージ')
  } finally {
    await author.context.close()
  }
  const deactivated = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/members/${author.memberId}/deactivate`),
  )
  expect(deactivated.ok()).toBe(true)

  await page.setViewportSize({ width: 320, height: 640 })

  let releaseAuthors!: () => void
  const authorsGate = new Promise<void>((resolve) => { releaseAuthors = resolve })
  let authorLookupSeen = false

  // Strip startup-seeded authors (json.timeline.authors) so the row first renders with the メンバー placeholder.
  await page.route(`**/api/v1/orgs/${org}/startup*`, async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const json = (await response.json()) as components['schemas']['StartupResponse']
    if (json.timeline?.authors) {
      json.timeline.authors = { identities: [] }
    }
    await route.fulfill({ response, json })
  })
  await page.route(`**/api/v1/orgs/${org}/message-authors`, async (route) => {
    authorLookupSeen = true
    await authorsGate
    await route.continue()
  })
  await page.route(`**/api/v1/orgs/${org}/members`, async (route) => {
    await authorsGate
    await route.continue()
  })

  await page.goto(`/o/${org}/c/${channel.id}`)

  const row = page.locator(`[data-message-id="${msg.id}"]`)
  const article = row.locator('article.ui-message-row')
  const sender = row.locator('.ui-message-row__sender')
  const senderName = row.locator('.ui-message-row__sender-name')
  const reveal = row.locator('.ui-message-row__sender-full')

  await expect(row).toBeVisible()
  await expect(sender).toHaveText('メンバー')
  await expect.poll(() => authorLookupSeen).toBe(true)
  await flushAnimationFrames(page)

  const measure = () =>
    row.evaluate((el) => {
      const articleEl = el.querySelector('article.ui-message-row')!
      const meta = el.querySelector('.ui-message-row__meta')!
      const content = el.querySelector('.ui-message-row__content')!
      const senderEl = el.querySelector('.ui-message-row__sender')
      const nameEl = el.querySelector('.ui-message-row__sender-name')
      const status = el.querySelector('.ui-message-row__sender-status')
      const scrollEl = el.closest('.timeline-scroll')
      const rowRect = articleEl.getBoundingClientRect()
      const metaRect = meta.getBoundingClientRect()
      const contentRect = content.getBoundingClientRect()
      const statusRect = status?.getBoundingClientRect() ?? null
      return {
        senderText: senderEl?.textContent ?? '',
        rowHeight: rowRect.height,
        metaHeight: metaRect.height,
        contentTop: contentRect.top,
        contentOffset: contentRect.top - rowRect.top,
        scrollTop: scrollEl ? scrollEl.scrollTop : 0,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        statusLeft: statusRect ? statusRect.left : null,
        statusRight: statusRect ? statusRect.right : null,
        statusWidth: statusRect ? statusRect.width : 0,
        rowRight: rowRect.right,
        senderNameScrollWidth: nameEl ? nameEl.scrollWidth : 0,
        senderNameClientWidth: nameEl ? nameEl.clientWidth : 0,
        senderNameTextOverflow: nameEl ? getComputedStyle(nameEl).textOverflow : '',
      }
    })

  const before = await measure()
  expect(before.senderText).toBe('メンバー')
  expect(before.scrollWidth).toBeLessThanOrEqual(before.innerWidth)

  releaseAuthors()
  await expect(sender).toHaveText(`${longName}（無効）`)
  await flushAnimationFrames(page)

  const after = await measure()
  expect(Math.abs(after.metaHeight - before.metaHeight)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(after.contentTop - before.contentTop)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(after.contentOffset - before.contentOffset)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(after.rowHeight - before.rowHeight)).toBeLessThanOrEqual(0.5)
  expect(after.scrollTop).toBe(before.scrollTop)
  expect(after.scrollWidth).toBeLessThanOrEqual(after.innerWidth)
  expect(after.statusWidth).toBeGreaterThan(0)
  expect(after.statusLeft).not.toBeNull()
  expect(after.statusLeft!).toBeGreaterThanOrEqual(0)
  expect(after.statusRight).not.toBeNull()
  expect(after.statusRight!).toBeLessThanOrEqual(after.innerWidth + 0.5)
  expect(after.statusRight!).toBeLessThanOrEqual(after.rowRight + 0.5)
  expect(after.senderNameTextOverflow).toBe('ellipsis')
  expect(after.senderNameScrollWidth).toBeGreaterThan(after.senderNameClientWidth)

  // Screen readers get the full name and state as ordinary accessible text (no aria-hidden on the real name).
  await expect(senderName).not.toHaveAttribute('aria-hidden', 'true')
  const ariaSnapshot = await article.ariaSnapshot()
  expect(ariaSnapshot).toContain(longName)
  expect(ariaSnapshot).toContain('（無効）')

  const assertRevealUnclippedInViewport = async () => {
    await expect(reveal).toBeVisible()
    await expect(reveal).toHaveText(`${longName}（無効）`)
    const box = await reveal.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        width: rect.width,
        height: rect.height,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
      }
    })
    expect(box.width).toBeGreaterThan(0)
    expect(box.height).toBeGreaterThan(0)
    expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1)
    expect(box.left).toBeGreaterThanOrEqual(0)
    expect(box.right).toBeLessThanOrEqual(box.innerWidth + 0.5)
    expect(box.docScrollWidth).toBeLessThanOrEqual(box.innerWidth)
  }

  // Hidden by default until hover, focus or tap.
  await expect(reveal).toHaveCount(0)

  // Reveal on row focus without moving header or body.
  await article.focus()
  await assertRevealUnclippedInViewport()
  const whileFocused = await measure()
  expect(Math.abs(whileFocused.metaHeight - before.metaHeight)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(whileFocused.contentTop - before.contentTop)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(whileFocused.rowHeight - before.rowHeight)).toBeLessThanOrEqual(0.5)

  await article.evaluate((el) => (el as HTMLElement).blur())
  await expect(reveal).toHaveCount(0)

  // Reveal on hover.
  await sender.hover()
  await assertRevealUnclippedInViewport()
  await page.mouse.move(0, 0)
  await expect(reveal).toHaveCount(0)

  // Reveal on touch (tap) without starting another action (e.g. opening the reply panel).
  await sender.tap()
  await assertRevealUnclippedInViewport()
  expect(page.url()).not.toContain('panel=')

  // Second tap dismisses the revealed full name cleanly.
  await sender.tap()
  await expect(reveal).toHaveCount(0)
})

test('focused sender reveal tracks viewport width changes without moving focus', async ({
  page,
  browser,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `relabel-resize-${crypto.randomUUID().slice(0, 8)}`)
  const longName = 'とても長い表示名のメンバー太郎さんテスト用'
  const author = await createMemberWithName(page.request, browser, org, longName)
  let msg: components['schemas']['Message']
  try {
    msg = await postMessage(author.context.request, org, channel.id, 'リサイズで表示名展開が追従することを確認する')
  } finally {
    await author.context.close()
  }
  const deactivated = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/members/${author.memberId}/deactivate`),
  )
  expect(deactivated.ok()).toBe(true)

  await page.setViewportSize({ width: 1280, height: 720 })
  await page.goto(`/o/${org}/c/${channel.id}`)

  const row = page.locator(`[data-message-id="${msg.id}"]`)
  const article = row.locator('article.ui-message-row')
  const sender = row.locator('.ui-message-row__sender')
  const senderName = row.locator('.ui-message-row__sender-name')
  const reveal = row.locator('.ui-message-row__sender-full')

  await expect(sender).toHaveText(`${longName}（無効）`)

  // At 1280 px the full name fits on one line, so focusing the row must not open a reveal.
  await expect.poll(async () => senderName.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await article.focus()
  await expect(article).toBeFocused()
  await expect(reveal).toHaveCount(0)

  // Shrinking to 320 px without moving focus truncates the name and must reveal it.
  await page.setViewportSize({ width: 320, height: 640 })
  await expect(article).toBeFocused()
  await expect.poll(async () => senderName.evaluate((el) => el.scrollWidth > el.clientWidth)).toBe(true)
  await expect(reveal).toBeVisible()
  await expect(reveal).toHaveText(`${longName}（無効）`)

  // Widening again without moving focus makes the name fit and must close the reveal.
  await page.setViewportSize({ width: 1280, height: 720 })
  await expect(article).toBeFocused()
  await expect.poll(async () => senderName.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
  await expect(reveal).toHaveCount(0)
})

test('long sender name reveal at bottom edge of 320px timeline stays inside scrollport and viewport', async ({
  page,
  browser,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `relabel-edge-${crypto.randomUUID().slice(0, 8)}`)
  const longName =
    'とても長い表示名のメンバー太郎さんテスト用さらに長い表示名でスクロール領域の下端からはみ出さないことを確認するためのとても長い名前テストデータ一番下のメッセージ行でも見切れないようにする確認用表示名'
  const author = await createMemberWithName(page.request, browser, org, longName)
  let targetMsg: components['schemas']['Message']
  try {
    const fillerBody = Array.from({ length: 6 }, (_, line) => `下端確認用の先行行 ${line + 1}`).join('\n')
    for (let i = 0; i < 4; i += 1) {
      await postMessage(page.request, org, channel.id, `${fillerBody} (${i + 1})`)
    }
    targetMsg = await postMessage(author.context.request, org, channel.id, '短い本文')
  } finally {
    await author.context.close()
  }
  const deactivated = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/members/${author.memberId}/deactivate`),
  )
  expect(deactivated.ok()).toBe(true)

  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/o/${org}/c/${channel.id}`)

  const row = page.locator(`[data-message-id="${targetMsg.id}"]`)
  const article = row.locator('article.ui-message-row')
  const sender = row.locator('.ui-message-row__sender')
  const reveal = row.locator('.ui-message-row__sender-full')

  await expect(row).toBeVisible()
  await expect(sender).toHaveText(`${longName}（無効）`)

  // Ensure the timeline is scrolled to the bottom so this short row sits at the bottom edge of the scrollport.
  await expect
    .poll(async () =>
      page.locator('.timeline-scroll').evaluate((el) => el.scrollHeight > el.clientHeight),
    )
    .toBe(true)
  await page.locator('.timeline-scroll').evaluate((el) => {
    el.scrollTop = el.scrollHeight
  })
  await flushAnimationFrames(page)

  await article.focus()
  await expect(article).toBeFocused()
  await expect(reveal).toBeVisible()
  await expect(reveal).toHaveText(`${longName}（無効）`)

  const geometry = await row.evaluate((el) => {
    const scrollEl = el.closest('.timeline-scroll')!
    const revealEl = el.querySelector('.ui-message-row__sender-full')!
    const scrollRect = scrollEl.getBoundingClientRect()
    const revealRect = revealEl.getBoundingClientRect()
    return {
      revealTop: revealRect.top,
      revealBottom: revealRect.bottom,
      revealLeft: revealRect.left,
      revealRight: revealRect.right,
      scrollTop: scrollRect.top,
      scrollBottom: scrollRect.bottom,
      scrollLeft: scrollRect.left,
      scrollRight: scrollRect.right,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }
  })

  // Whole reveal bounding box must stay inside the timeline scrollport's visible rect (all four edges).
  expect(geometry.revealTop).toBeGreaterThanOrEqual(geometry.scrollTop - 0.5)
  expect(geometry.revealBottom).toBeLessThanOrEqual(geometry.scrollBottom + 0.5)
  expect(geometry.revealLeft).toBeGreaterThanOrEqual(geometry.scrollLeft - 0.5)
  expect(geometry.revealRight).toBeLessThanOrEqual(geometry.scrollRight + 0.5)

  // Whole reveal bounding box must also stay inside the viewport (all four edges).
  expect(geometry.revealTop).toBeGreaterThanOrEqual(0)
  expect(geometry.revealBottom).toBeLessThanOrEqual(geometry.innerHeight + 0.5)
  expect(geometry.revealLeft).toBeGreaterThanOrEqual(0)
  expect(geometry.revealRight).toBeLessThanOrEqual(geometry.innerWidth + 0.5)

  // Reveal must remain aria-hidden and must not intercept row keyboard shortcuts (Esc returns focus to Composer).
  await expect(reveal).toHaveAttribute('aria-hidden', 'true')
  await page.keyboard.press('Escape')
  await expect(article).not.toBeFocused()
  await expect(reveal).toHaveCount(0)
})
