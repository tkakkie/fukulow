import { expect, test, type APIRequestContext } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

type Message = components['schemas']['Message']
type SendScope = Pick<components['schemas']['SendMessageRequest'], 'topic_name' | 'reply_to'>

async function postMessage(
  request: APIRequestContext,
  org: string,
  channelId: string,
  body: string,
  scope?: SendScope,
): Promise<Message> {
  const response = await secretSafe(() =>
    request.post(`/api/v1/orgs/${org}/channels/${channelId}/messages`, {
      data: { body, client_message_id: crypto.randomUUID(), ...scope },
    }),
  )
  expect(response.status()).toBe(201)
  return (await secretSafe(() => response.json())) as Message
}

test('scopes Message Search to the open Channel or DM from a Topic and a Reply', async ({ page, browser, baseURL }) => {
  const org = await signInOwner(page.request)
  const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 10)
  const keyword = `scope${suffix}`
  const channel = await createChannel(page.request, org, `scope-${suffix}`)
  const other = await createChannel(page.request, org, `other-${suffix}`)
  const base = `/api/v1/orgs/${org}`
  const peerContext = await browser.newContext({ baseURL })
  let peerId: string
  try {
    const email = `scope-${suffix}@example.invalid`
    const created = await secretSafe(() => page.request.post(`${base}/invites`, { data: { email, role: 'member' } }))
    expect(created.status()).toBe(201)
    const { token } = (await secretSafe(() => created.json())) as components['schemas']['InviteResponse']
    const accepted = await secretSafe(() => peerContext.request.post(`${base}/invites/accept`, {
      data: { token, email, name: `Search peer ${suffix}`, password: 'Scoped search test password' },
    }))
    expect(accepted.ok()).toBe(true)
    const peer = (await secretSafe(() => accepted.json())) as components['schemas']['Identity']
    peerId = peer.member.id
  } finally {
    await peerContext.close()
  }
  const openedDm = await secretSafe(() => page.request.post(`${base}/dms`, { data: { member_id: peerId } }))
  expect(openedDm.status()).toBe(201)
  const dm = (await secretSafe(() => openedDm.json())) as components['schemas']['DmDiscovery']

  const topic = await postMessage(page.request, org, channel.id, `${keyword} topic hit`, { topic_name: '検索トピック' })
  expect(topic.topic_id).toBeTruthy()
  const reply = await postMessage(page.request, org, channel.id, `${keyword} reply hit`, { reply_to: topic.id })
  for (let index = 1; index <= 19; index++) {
    await postMessage(page.request, org, channel.id, `${keyword} channel timeline ${index}`)
  }
  await postMessage(page.request, org, other.id, `${keyword} other Channel`)
  await postMessage(page.request, org, dm.id, `${keyword} DM`)
  const archive = await secretSafe(() => page.request.patch(`${base}/channels/${other.id}`, { data: { archived: true } }))
  expect(archive.ok()).toBe(true)

  const submitted: URLSearchParams[] = []
  page.on('request', request => {
    const url = new URL(request.url())
    if (url.pathname === `${base}/search`) submitted.push(url.searchParams)
  })
  const main = page.locator('#main-content')
  const form = main.getByRole('search', { name: 'メッセージを検索' })
  const scope = form.getByRole('combobox', { name: '検索範囲' })
  const results = main.getByRole('list', { name: '検索結果一覧' })
  const button = form.getByRole('button', { name: '検索', exact: true })
  const topicUrl = `/o/${org}/c/${channel.id}/t/${topic.topic_id}`

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(topicUrl)
  await expect(main.getByRole('heading', { name: '検索トピック', exact: true })).toBeVisible()
  await expect(scope).toHaveValue('organization')
  await form.getByRole('searchbox').fill(keyword)
  await button.click()
  await expect(results.getByText(`${keyword} other Channel`)).toBeVisible()
  await expect(results.getByText(`${keyword} DM`)).toBeVisible()
  expect(submitted[0].has('channel_id')).toBe(false)

  await scope.selectOption({ label: 'このチャンネル' })
  await expect(results).toHaveCount(0)
  expect(submitted).toHaveLength(1)
  await button.click()
  await expect(results.locator('article')).toHaveCount(20)
  await expect(results.getByText(`${keyword} other Channel`)).toHaveCount(0)
  await expect(results.getByText(`${keyword} DM`)).toHaveCount(0)
  await expect(results.getByText(`${keyword} channel timeline 19`)).toBeVisible()
  expect(submitted[1].get('channel_id')).toBe(channel.id)
  const more = main.getByRole('button', { name: 'さらに読み込む' })
  await more.click()
  await expect(results.locator('article')).toHaveCount(21)
  await expect(more).toHaveCount(0)
  expect(submitted[2].get('channel_id')).toBe(channel.id)
  expect(submitted[2].get('cursor')).toBeTruthy()

  await results.getByRole('button', { name: /topic hit/ }).click()
  await expect(page).toHaveURL(new RegExp(`${topicUrl}$`))
  await expect(main.locator('.ui-message-row--search-match')).toContainText(`${keyword} topic hit`)

  await page.setViewportSize({ width: 375, height: 812 })
  await page.goto(`${topicUrl}?panel=reply:${topic.id}`)
  const panel = page.getByRole('complementary', { name: '返信のつながり' })
  const replyForm = panel.getByRole('search', { name: 'メッセージを検索' })
  await replyForm.getByRole('combobox', { name: '検索範囲' }).selectOption({ label: 'このチャンネル' })
  await replyForm.getByRole('searchbox').fill(keyword)
  await replyForm.getByRole('button', { name: '検索', exact: true }).click()
  await expect(form.getByRole('searchbox')).toBeFocused()
  await expect(results.locator('article')).toHaveCount(20)
  await expect(results.getByText(`${keyword} channel timeline 19`)).toBeVisible()
  expect(submitted[3].get('channel_id')).toBe(channel.id)
  await results.getByRole('button', { name: /reply hit/ }).click()
  const matchedReply = panel.locator('.ui-message-row--search-match')
  await expect(matchedReply).toContainText(`${keyword} reply hit`)
  await expect(matchedReply.locator('xpath=ancestor::*[@data-message-id]')).toHaveAttribute('data-message-id', reply.id)
  await expect(matchedReply).toBeInViewport()

  const deactivate = await secretSafe(() => page.request.post(`${base}/members/${peerId}/deactivate`))
  expect(deactivate.status()).toBe(204)
  await page.goto(`/o/${org}/c/${dm.id}`)
  await expect(main.getByText(/このメンバーは無効化されています/)).toBeVisible()
  await expect(scope).toHaveValue('organization')
  await scope.selectOption({ label: 'このダイレクトメッセージ' })
  await form.getByRole('searchbox').fill(keyword)
  await button.click()
  await expect(results.locator('article')).toHaveCount(1)
  await expect(results.getByText(`${keyword} DM`)).toBeVisible()
  expect(submitted[4].get('channel_id')).toBe(dm.id)

  await page.goto(`/o/${org}/c/${other.id}`)
  await expect(main.getByText(/このチャンネルはアーカイブされています/)).toBeVisible()
  await scope.selectOption({ label: 'このチャンネル' })
  await form.getByRole('searchbox').fill(keyword)
  await button.click()
  await expect(results.locator('article')).toHaveCount(1)
  await expect(results.getByText(`${keyword} other Channel`)).toBeVisible()
  expect(submitted[5].get('channel_id')).toBe(other.id)
})

test('searches Messages, loads the next page by cursor, and opens a hit at the Message', async ({ page }) => {
  const org = await signInOwner(page.request)
  const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 10)
  const channel = await createChannel(page.request, org, `search-${suffix}`)
  const keyword = `srch${suffix}`

  // Post 23 multi-line matching Messages sequentially so created_at/id order is deterministic across pages
  // and the oldest Message starts outside the initial bottom-pinned viewport.
  const messages: Message[] = []
  for (let i = 1; i <= 23; i++) {
    messages.push(
      await postMessage(
        page.request,
        org,
        channel.id,
        `${keyword} item ${String(i).padStart(2, '0')}\nscroll filler line 2\nscroll filler line 3`,
      ),
    )
  }

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

  const main = page.locator('#main-content')
  const searchForm = main.getByRole('search', { name: 'メッセージを検索' })
  await searchForm.getByRole('searchbox', { name: 'メッセージを検索' }).fill(keyword)
  await searchForm.getByRole('button', { name: '検索', exact: true }).click()

  await expect(main.getByRole('heading', { name: '検索結果', exact: true })).toBeVisible()
  const list = main.getByRole('list', { name: '検索結果一覧' })
  await expect(list.locator('article')).toHaveCount(20)
  await expect(list.locator('article').first()).toContainText(`${keyword} item 23`)
  await expect(list.locator('article').first()).toContainText(`# ${channel.name}`)
  await expect(list.locator('article').first()).toContainText('Alice')

  const loadMore = main.getByRole('button', { name: 'さらに読み込む', exact: true })
  await expect(loadMore).toBeVisible()
  await loadMore.click()

  await expect(list.locator('article')).toHaveCount(23)
  await expect(loadMore).toHaveCount(0)

  const oldestHit = list.getByRole('button', { name: new RegExp(`${keyword} item 01`) })
  await expect(oldestHit).toBeVisible()
  await oldestHit.click()

  await expect(page).toHaveURL(new RegExp(`/o/${org}/c/${channel.id}$`))
  const matchedRow = main.locator('.ui-message-row--search-match')
  await expect(matchedRow).toBeVisible()
  await expect(matchedRow).toContainText(`${keyword} item 01`)
  const row = matchedRow.locator('xpath=ancestor::*[@data-message-id]')
  await expect(row).toHaveAttribute('data-message-id', messages[0].id)
  await expect(row).toBeInViewport()
})

test('private-Channel non-member gets no hit while the member sees it', async ({ page, browser }) => {
  const org = await signInOwner(page.request)
  const suffix = crypto.randomUUID().replace(/-/g, '').slice(0, 10)
  const privateKeyword = `priv${suffix}`

  const channelRes = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/channels`, {
      data: { name: `priv-${suffix}`, visibility: 'private' },
    }),
  )
  expect(channelRes.status()).toBe(201)
  const privateChannel = (await secretSafe(() => channelRes.json())) as components['schemas']['Channel']
  await postMessage(page.request, org, privateChannel.id, `secret ${privateKeyword} body`)

  const email = `member-${suffix}@example.invalid`
  const memberPassword = 'Member search test password 725'
  const inviteRes = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/invites`, {
      data: { email, role: 'member' },
    }),
  )
  expect(inviteRes.status()).toBe(201)
  const invite = (await secretSafe(() => inviteRes.json())) as components['schemas']['InviteResponse']

  // Owner (member of the private Channel) gets the hit.
  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/o/${org}/c/${privateChannel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')
  const ownerMain = page.locator('#main-content')
  const ownerForm = ownerMain.getByRole('search', { name: 'メッセージを検索' })
  await ownerForm.getByRole('searchbox', { name: 'メッセージを検索' }).fill(privateKeyword)
  await ownerForm.getByRole('button', { name: '検索', exact: true }).click()
  await expect(ownerMain.getByRole('list', { name: '検索結果一覧' }).locator('article')).toHaveCount(1)

  // Second Member (not a member of the private Channel) gets no hit.
  const memberContext = await browser.newContext()
  try {
    const acceptRes = await secretSafe(() =>
      memberContext.request.post(`/api/v1/orgs/${org}/invites/accept`, {
        data: {
          token: invite.token,
          email,
          name: `Bob ${suffix}`,
          password: memberPassword,
        },
      }),
    )
    expect(acceptRes.ok()).toBe(true)

    const memberPage = await memberContext.newPage()
    await memberPage.setViewportSize({ width: 1280, height: 800 })
    await memberPage.goto('/')
    await memberPage.getByLabel('メールアドレス', { exact: true }).fill(email)
    await memberPage.getByLabel('パスワード', { exact: true }).fill(memberPassword)
    await memberPage.getByRole('button', { name: 'ログイン', exact: true }).click()
    await expect(memberPage.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

    const memberMain = memberPage.locator('#main-content')
    const memberForm = memberMain.getByRole('search', { name: 'メッセージを検索' })
    await memberForm.getByRole('searchbox', { name: 'メッセージを検索' }).fill(privateKeyword)
    await memberForm.getByRole('button', { name: '検索', exact: true }).click()

    await expect(memberMain.getByText('一致するメッセージが見つかりませんでした。')).toBeVisible()
    await expect(memberMain.getByRole('list', { name: '検索結果一覧' })).toHaveCount(0)
  } finally {
    await memberContext.close()
  }
})
