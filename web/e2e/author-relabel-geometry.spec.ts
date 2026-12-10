import { expect, test, type APIRequestContext, type Browser, type Locator, type Page } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

const mainComposer = (page: Page) => page.locator('#main-content').getByRole('textbox', { name: 'メッセージ', exact: true })

async function measureRevealBounds(row: Locator) {
  return row.evaluate((el) => {
    const scrollEl = el.closest('.timeline-scroll')!
    const revealEl = el.querySelector('.ui-message-row__sender-full')!
    const scrollRect = scrollEl.getBoundingClientRect()
    const revealRect = revealEl.getBoundingClientRect()
    const clientLeft = scrollRect.left + scrollEl.clientLeft
    const clientTop = scrollRect.top + scrollEl.clientTop
    const clientRight = clientLeft + scrollEl.clientWidth
    const clientBottom = clientTop + scrollEl.clientHeight
    return {
      revealTop: revealRect.top,
      revealBottom: revealRect.bottom,
      revealLeft: revealRect.left,
      revealRight: revealRect.right,
      revealWidth: revealRect.width,
      revealHeight: revealRect.height,
      scrollClientTop: clientTop,
      scrollClientBottom: clientBottom,
      scrollClientLeft: clientLeft,
      scrollClientRight: clientRight,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    }
  })
}

async function expectRevealInsideBounds(row: Locator, reveal: Locator) {
  await expect(reveal).toBeVisible()
  await expect
    .poll(async () => {
      const g = await measureRevealBounds(row)
      return (
        g.revealWidth > 0 &&
        g.revealHeight > 0 &&
        g.revealTop >= g.scrollClientTop - 0.5 &&
        g.revealBottom <= g.scrollClientBottom + 0.5 &&
        g.revealLeft >= g.scrollClientLeft - 0.5 &&
        g.revealRight <= g.scrollClientRight + 0.5 &&
        g.revealTop >= 0 &&
        g.revealBottom <= g.innerHeight + 0.5 &&
        g.revealLeft >= 0 &&
        g.revealRight <= g.innerWidth + 0.5
      )
    })
    .toBe(true)

  const g = await measureRevealBounds(row)
  expect(g.revealWidth).toBeGreaterThan(0)
  expect(g.revealHeight).toBeGreaterThan(0)
  // Whole reveal bounding box must stay inside the timeline scrollport's client rect (all four edges).
  expect(g.revealTop).toBeGreaterThanOrEqual(g.scrollClientTop - 0.5)
  expect(g.revealBottom).toBeLessThanOrEqual(g.scrollClientBottom + 0.5)
  expect(g.revealLeft).toBeGreaterThanOrEqual(g.scrollClientLeft - 0.5)
  expect(g.revealRight).toBeLessThanOrEqual(g.scrollClientRight + 0.5)
  // Whole reveal bounding box must also stay inside the viewport (all four edges).
  expect(g.revealTop).toBeGreaterThanOrEqual(0)
  expect(g.revealBottom).toBeLessThanOrEqual(g.innerHeight + 0.5)
  expect(g.revealLeft).toBeGreaterThanOrEqual(0)
  expect(g.revealRight).toBeLessThanOrEqual(g.innerWidth + 0.5)
}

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

  // Hold sender names until after the row has rendered with the メンバー placeholder.
  await page.route(url => url.pathname === `/api/v1/orgs/${org}/initial-timeline` &&
    url.searchParams.get('channel_id') === channel.id, async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const json = (await response.json()) as components['schemas']['InitialTimelineResponse']
    if (json.timeline?.authors) {
      json.timeline.authors = { identities: [] }
    }
    await route.fulfill({ response, json })
  })
  await page.route(`**/api/v1/orgs/${org}/channels/${channel.id}/timeline*`, async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const json = (await response.json()) as components['schemas']['TimelinePage']
    await route.fulfill({ response, json: { ...json, authors: { identities: [] } } })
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
    await expectRevealInsideBounds(row, reveal)
    await expect(reveal).toHaveText(`${longName}（無効）`)
    const box = await reveal.evaluate((el) => {
      return {
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        innerWidth: window.innerWidth,
        docScrollWidth: document.documentElement.scrollWidth,
      }
    })
    expect(box.scrollWidth).toBeLessThanOrEqual(box.clientWidth + 1)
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

  // Tap on the interactive sender button opens the Member profile popover revealing the full deactivated name
  // unclipped in the viewport without starting another action (e.g. opening the reply panel).
  const profilePopover = page.getByRole('dialog', { name: 'メンバープロフィール' })
  await sender.tap()
  await expect(profilePopover).toBeVisible()
  await expect(profilePopover.locator('.ui-profile-popover__name')).toHaveText(`${longName}（無効）`)
  const popoverBox = await profilePopover.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
    }
  })
  expect(popoverBox.left).toBeGreaterThanOrEqual(0)
  expect(popoverBox.right).toBeLessThanOrEqual(popoverBox.innerWidth + 0.5)
  expect(popoverBox.top).toBeGreaterThanOrEqual(0)
  expect(popoverBox.bottom).toBeLessThanOrEqual(popoverBox.innerHeight + 0.5)
  expect(popoverBox.scrollWidth).toBeLessThanOrEqual(popoverBox.clientWidth + 1)
  expect(popoverBox.docScrollWidth).toBeLessThanOrEqual(popoverBox.innerWidth)
  expect(page.url()).not.toContain('panel=')

  // Second tap on the sender button dismisses the popover cleanly.
  await sender.tap()
  await expect(profilePopover).toHaveCount(0)
  await expect(reveal).toHaveCount(0)

  // At 320 px with 200% text zoom, the popover stays capped to the viewport and allows internal scrolling
  // so the full deactivated name and all actions remain reachable without clipping.
  const baseFontSize = await page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize))
  await page.evaluate((size) => {
    document.documentElement.style.fontSize = `${size * 2}px`
  }, baseFontSize)
  await expect
    .poll(() => page.evaluate(() => parseFloat(getComputedStyle(document.documentElement).fontSize)))
    .toBe(baseFontSize * 2)
  await flushAnimationFrames(page)

  await sender.focus()
  await page.keyboard.press('Enter')
  await expect(profilePopover).toBeVisible()
  const zoomedName = profilePopover.locator('.ui-profile-popover__name')
  const zoomedClose = profilePopover.getByRole('button', { name: 'プロフィールを閉じる(Esc)' })
  const zoomedMention = profilePopover.getByRole('button', { name: 'メンションする' })
  await expect(zoomedName).toHaveText(`${longName}（無効）`)

  const zoomedPopoverBox = await profilePopover.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return {
      left: rect.left,
      right: rect.right,
      top: rect.top,
      bottom: rect.bottom,
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
      docScrollWidth: document.documentElement.scrollWidth,
    }
  })
  expect(zoomedPopoverBox.left).toBeGreaterThanOrEqual(0)
  expect(zoomedPopoverBox.right).toBeLessThanOrEqual(zoomedPopoverBox.innerWidth + 0.5)
  expect(zoomedPopoverBox.top).toBeGreaterThanOrEqual(0)
  expect(zoomedPopoverBox.bottom).toBeLessThanOrEqual(zoomedPopoverBox.innerHeight + 0.5)
  expect(zoomedPopoverBox.scrollWidth).toBeLessThanOrEqual(zoomedPopoverBox.clientWidth + 1)
  expect(zoomedPopoverBox.docScrollWidth).toBeLessThanOrEqual(zoomedPopoverBox.innerWidth)

  const assertReachableInPopover = async (target: Locator) => {
    await target.scrollIntoViewIfNeeded()
    await expect(target).toBeVisible()
    const box = await target.evaluate((el) => {
      const rect = el.getBoundingClientRect()
      const dialog = el.closest('dialog')!
      const dialogRect = dialog.getBoundingClientRect()
      return {
        left: rect.left,
        right: rect.right,
        top: rect.top,
        bottom: rect.bottom,
        dialogLeft: dialogRect.left,
        dialogRight: dialogRect.right,
        dialogTop: dialogRect.top,
        dialogBottom: dialogRect.bottom,
        innerWidth: window.innerWidth,
        innerHeight: window.innerHeight,
      }
    })
    expect(box.left).toBeGreaterThanOrEqual(Math.max(0, box.dialogLeft - 0.5))
    expect(box.right).toBeLessThanOrEqual(Math.min(box.innerWidth, box.dialogRight) + 0.5)
    expect(box.top).toBeGreaterThanOrEqual(Math.max(0, box.dialogTop - 0.5))
    expect(box.bottom).toBeLessThanOrEqual(Math.min(box.innerHeight, box.dialogBottom) + 0.5)
  }

  await assertReachableInPopover(zoomedName)
  await assertReachableInPopover(zoomedClose)
  await assertReachableInPopover(zoomedMention)

  // Constrain viewport height further so the popover must scroll internally to reach the name and action.
  await page.setViewportSize({ width: 320, height: 240 })
  await flushAnimationFrames(page)
  const shortPopoverBox = await profilePopover.evaluate((el) => {
    const rect = el.getBoundingClientRect()
    return {
      top: rect.top,
      bottom: rect.bottom,
      scrollHeight: el.scrollHeight,
      clientHeight: el.clientHeight,
      innerHeight: window.innerHeight,
    }
  })
  expect(shortPopoverBox.top).toBeGreaterThanOrEqual(0)
  expect(shortPopoverBox.bottom).toBeLessThanOrEqual(shortPopoverBox.innerHeight + 0.5)
  expect(shortPopoverBox.scrollHeight).toBeGreaterThan(shortPopoverBox.clientHeight)
  await assertReachableInPopover(zoomedName)
  await assertReachableInPopover(zoomedMention)

  // Tapping the action works at 320 px / 200% text zoom and dismisses the popover.
  await zoomedMention.tap({ timeout: 5000 })
  await expect(profilePopover).toHaveCount(0)
  await expect(mainComposer(page)).toHaveValue(`@{member:${author.memberId}} `)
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
  await expectRevealInsideBounds(row, reveal)
  await expect(reveal).toHaveText(`${longName}（無効）`)

  // Reveal must remain aria-hidden and must not intercept row keyboard shortcuts (Esc returns focus to Composer).
  await expect(reveal).toHaveAttribute('aria-hidden', 'true')
  await page.keyboard.press('Escape')
  await expect(article).not.toBeFocused()
  await expect(mainComposer(page)).toBeFocused()
  await expect(reveal).toHaveCount(0)
})

test('focused sender reveal hides when scrolled out of view and returns in bounds without moving focus', async ({
  page,
  browser,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `relabel-scroll-${crypto.randomUUID().slice(0, 8)}`)
  const longName = 'とても長い表示名のメンバー太郎さんテスト用スクロール範囲外非表示確認'
  const author = await createMemberWithName(page.request, browser, org, longName)
  let targetMsg: components['schemas']['Message']
  try {
    targetMsg = await postMessage(author.context.request, org, channel.id, '対象メッセージ本文')
    const fillerBody = Array.from({ length: 6 }, (_, line) => `スクロール確認用の後続行 ${line + 1}`).join('\n')
    for (let i = 0; i < 6; i += 1) {
      await postMessage(page.request, org, channel.id, `${fillerBody} (${i + 1})`)
    }
  } finally {
    await author.context.close()
  }
  const deactivated = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/members/${author.memberId}/deactivate`),
  )
  expect(deactivated.ok()).toBe(true)

  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/o/${org}/c/${channel.id}`)

  const scrollContainer = page.locator('.timeline-scroll')
  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.scrollHeight > el.clientHeight + 250))
    .toBe(true)

  // Scroll to the top so targetMsg is visible at the top of the scrollport.
  await scrollContainer.evaluate((el) => {
    el.scrollTop = 0
  })

  const row = page.locator(`[data-message-id="${targetMsg.id}"]`)
  const article = row.locator('article.ui-message-row')
  const sender = row.locator('.ui-message-row__sender')
  const reveal = row.locator('.ui-message-row__sender-full')

  await expect(row).toBeVisible()
  await expect(sender).toHaveText(`${longName}（無効）`)

  await article.focus()
  await expect(article).toBeFocused()
  await expectRevealInsideBounds(row, reveal)

  // Scroll the focused row's header completely above the visible scrollport (within 560px overscan so it stays mounted).
  await row.evaluate((el) => {
    const scrollEl = el.closest('.timeline-scroll')!
    const metaEl = el.querySelector('.ui-message-row__meta')!
    const scrollRect = scrollEl.getBoundingClientRect()
    const clientTop = scrollRect.top + scrollEl.clientTop
    const metaRect = metaEl.getBoundingClientRect()
    const delta = metaRect.bottom - clientTop + 80
    scrollEl.scrollTop += Math.max(120, Math.ceil(delta))
  })

  await expect(article).toBeFocused()
  await expect(reveal).toBeHidden()

  // Scroll back into view: focus never moved, and the reveal returns inside bounds.
  await scrollContainer.evaluate((el) => {
    el.scrollTop = 0
  })
  await expect(article).toBeFocused()
  await expectRevealInsideBounds(row, reveal)
  await expect(reveal).toHaveText(`${longName}（無効）`)

  await page.keyboard.press('Escape')
  await expect(mainComposer(page)).toBeFocused()
  await expect(reveal).toHaveCount(0)
})

test('open sender reveal stays inside scrollport client rect when timeline height shrinks', async ({
  page,
  browser,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `relabel-shrink-${crypto.randomUUID().slice(0, 8)}`)
  const longName =
    'とても長い表示名のメンバー太郎さんテスト用さらに長い表示名でタイムラインの高さ縮小時にもスクロール領域からはみ出さないことを確認するためのとても長い名前テストデータ'
  const author = await createMemberWithName(page.request, browser, org, longName)
  let targetMsg: components['schemas']['Message']
  try {
    targetMsg = await postMessage(author.context.request, org, channel.id, '高さ縮小確認用の対象メッセージ')
    const fillerBody = Array.from({ length: 5 }, (_, line) => `高さ縮小確認用の後続行 ${line + 1}`).join('\n')
    for (let i = 0; i < 4; i += 1) {
      await postMessage(page.request, org, channel.id, `${fillerBody} (${i + 1})`)
    }
  } finally {
    await author.context.close()
  }
  const deactivated = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/members/${author.memberId}/deactivate`),
  )
  expect(deactivated.ok()).toBe(true)

  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(`/o/${org}/c/${channel.id}`)

  const scrollContainer = page.locator('.timeline-scroll')
  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.scrollHeight > el.clientHeight))
    .toBe(true)
  await scrollContainer.evaluate((el) => {
    el.scrollTop = 0
  })

  const row = page.locator(`[data-message-id="${targetMsg.id}"]`)
  const article = row.locator('article.ui-message-row')
  const sender = row.locator('.ui-message-row__sender')
  const reveal = row.locator('.ui-message-row__sender-full')

  await expect(row).toBeVisible()
  await expect(sender).toHaveText(`${longName}（無効）`)

  await article.focus()
  await expect(article).toBeFocused()
  await expectRevealInsideBounds(row, reveal)

  const heightBeforeShrink = await reveal.evaluate((el) => el.getBoundingClientRect().height)
  expect(heightBeforeShrink).toBeGreaterThan(60)

  // Shrink the timeline scrollport height only (no viewport resize, no name width change) to smaller than the reveal.
  const shrunkHeight = Math.max(48, Math.floor(heightBeforeShrink * 0.6))
  await scrollContainer.evaluate((el, h) => {
    const htmlEl = el as HTMLElement
    htmlEl.style.flex = '0 0 auto'
    htmlEl.style.height = `${h}px`
    htmlEl.style.maxHeight = `${h}px`
  }, shrunkHeight)

  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.clientHeight))
    .toBeLessThanOrEqual(shrunkHeight)

  // Reveal must re-measure via scrollport ResizeObserver and stay capped inside the shrunk scrollport client rect.
  await expect(article).toBeFocused()
  await expectRevealInsideBounds(row, reveal)

  // Shrink further below the reveal's minimum rendered height while keeping the sender header intersecting the scrollport.
  const tinyHeight = 8
  await scrollContainer.evaluate((el, h) => {
    const htmlEl = el as HTMLElement
    htmlEl.style.flex = '0 0 auto'
    htmlEl.style.padding = '0'
    htmlEl.style.height = `${h}px`
    htmlEl.style.maxHeight = `${h}px`
  }, tinyHeight)

  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.clientHeight))
    .toBeLessThanOrEqual(tinyHeight)

  await row.evaluate((el) => {
    const scrollEl = el.closest('.timeline-scroll')!
    const metaEl = el.querySelector('.ui-message-row__meta')!
    const scrollRect = scrollEl.getBoundingClientRect()
    const metaRect = metaEl.getBoundingClientRect()
    const clientTop = scrollRect.top + scrollEl.clientTop
    scrollEl.scrollTop += metaRect.top - clientTop
  })

  const tinyGeometry = await row.evaluate((el) => {
    const scrollEl = el.closest('.timeline-scroll')!
    const metaEl = el.querySelector('.ui-message-row__meta')!
    const scrollRect = scrollEl.getBoundingClientRect()
    const metaRect = metaEl.getBoundingClientRect()
    const clientTop = scrollRect.top + scrollEl.clientTop
    const clientBottom = clientTop + scrollEl.clientHeight
    return {
      clientHeight: scrollEl.clientHeight,
      headerIntersects: metaRect.bottom > clientTop && metaRect.top < clientBottom,
    }
  })
  expect(tinyGeometry.clientHeight).toBeLessThanOrEqual(tinyHeight)
  expect(tinyGeometry.headerIntersects).toBe(true)

  await expect(article).toBeFocused()
  await expect(reveal).toBeHidden()

  // Grow the scrollport back: focus stays on the row and the reveal returns fully inside bounds.
  await scrollContainer.evaluate((el) => {
    const htmlEl = el as HTMLElement
    htmlEl.style.flex = ''
    htmlEl.style.padding = ''
    htmlEl.style.height = ''
    htmlEl.style.maxHeight = ''
  })
  await expect
    .poll(async () => scrollContainer.evaluate((el) => el.clientHeight))
    .toBeGreaterThan(shrunkHeight)

  await expect(article).toBeFocused()
  await expectRevealInsideBounds(row, reveal)
})
