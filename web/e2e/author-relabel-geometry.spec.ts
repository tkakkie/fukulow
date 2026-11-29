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

  // Strip startup-seeded authors so the row first renders with the メンバー placeholder after the short wait.
  await page.route(`**/api/v1/orgs/${org}/startup*`, async (route) => {
    const response = await route.fetch()
    if (!response.ok()) {
      await route.fulfill({ response })
      return
    }
    const json = (await response.json()) as Record<string, unknown>
    if (json.authors && typeof json.authors === 'object') {
      json.authors = { identities: [] }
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
  const sender = row.locator('.ui-message-row__sender')
  await expect(row).toBeVisible()
  await expect(sender).toHaveText('メンバー')
  await flushAnimationFrames(page)

  const measure = () =>
    row.evaluate((el) => {
      const article = el.querySelector('article.ui-message-row')!
      const meta = el.querySelector('.ui-message-row__meta')!
      const content = el.querySelector('.ui-message-row__content')!
      const status = el.querySelector('.ui-message-row__sender-status')
      const scrollEl = el.closest('.timeline-scroll')
      const rowRect = article.getBoundingClientRect()
      const metaRect = meta.getBoundingClientRect()
      const contentRect = content.getBoundingClientRect()
      const statusRect = status?.getBoundingClientRect() ?? null
      return {
        rowHeight: rowRect.height,
        metaHeight: metaRect.height,
        contentTop: contentRect.top,
        contentOffset: contentRect.top - rowRect.top,
        scrollTop: scrollEl ? scrollEl.scrollTop : 0,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
        statusRight: statusRect ? statusRect.right : null,
        statusWidth: statusRect ? statusRect.width : 0,
        rowRight: rowRect.right,
      }
    })

  const before = await measure()
  expect(before.scrollWidth).toBeLessThanOrEqual(before.innerWidth)

  releaseAuthors()
  await expect(sender).toHaveText(`${longName}（無効）`)
  expect(authorLookupSeen).toBe(true)
  await flushAnimationFrames(page)

  const after = await measure()
  expect(Math.abs(after.metaHeight - before.metaHeight)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(after.contentTop - before.contentTop)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(after.contentOffset - before.contentOffset)).toBeLessThanOrEqual(0.5)
  expect(Math.abs(after.rowHeight - before.rowHeight)).toBeLessThanOrEqual(0.5)
  expect(after.scrollTop).toBe(before.scrollTop)
  expect(after.scrollWidth).toBeLessThanOrEqual(after.innerWidth)
  expect(after.statusWidth).toBeGreaterThan(0)
  expect(after.statusRight).not.toBeNull()
  expect(after.statusRight!).toBeLessThanOrEqual(after.rowRight + 0.5)
})
