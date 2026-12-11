import { expect, test, type APIRequestContext, type Locator } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { createChannel, secretSafe, signInOwner } from './helpers.ts'

async function readSelection(textarea: Locator) {
  return await textarea.evaluate((el) => {
    const ta = el as HTMLTextAreaElement
    return {
      value: ta.value,
      start: ta.selectionStart,
      end: ta.selectionEnd,
      direction: ta.selectionDirection,
    }
  })
}

async function setSelection(
  textarea: Locator,
  start: number,
  end: number,
  direction: 'forward' | 'backward' | 'none' = 'forward',
) {
  await textarea.evaluate(
    (el, sel) => {
      const ta = el as HTMLTextAreaElement
      ta.focus()
      ta.setSelectionRange(sel.start, sel.end, sel.direction)
    },
    { start, end, direction },
  )
}

async function inviteMember(
  owner: APIRequestContext,
  peer: APIRequestContext,
  org: string,
  name: string,
): Promise<string> {
  const email = `composer-fmt-${crypto.randomUUID()}@example.invalid`
  const password = 'composer format test password'
  const base = `/api/v1/orgs/${org}/invites`
  const created = await secretSafe(() => owner.post(base, { data: { email, role: 'member' } }))
  expect(created.status()).toBe(201)
  const { token } = (await secretSafe(() => created.json())) as components['schemas']['InviteResponse']
  const accepted = await secretSafe(() =>
    peer.post(`${base}/accept`, { data: { token, email, password, name } }),
  )
  expect(accepted.ok()).toBe(true)
  const identity = (await secretSafe(() => accepted.json())) as components['schemas']['Identity']
  return identity.member.id
}

test('Composer format buttons (#1609): Tab + Enter/Space activation, focus/selection, backward direction, and holding Enter sends nothing', async ({
  page,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `cfmt-keys-${crypto.randomUUID().slice(0, 8)}`)

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

  const main = page.locator('#main-content')
  const textarea = main.locator('textarea[name="body"]')
  const boldBtn = main.getByRole('button', { name: '太字にする', exact: true })
  const codeBtn = main.getByRole('button', { name: 'インラインコードにする', exact: true })
  const sendBtn = main.getByRole('button', { name: '送信', exact: true })

  // 1. Tab order is format buttons -> textarea -> Send; Shift+Tab to Bold and activate with Enter (preserving backward selection direction)
  await textarea.fill('こんにちは世界')
  await setSelection(textarea, 5, 7, 'backward')
  await page.keyboard.press('Tab')
  await expect(sendBtn).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(textarea).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(codeBtn).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(boldBtn).toBeFocused()
  await page.keyboard.press('Enter')

  await expect(textarea).toBeFocused()
  await expect.poll(() => readSelection(textarea)).toEqual({
    value: 'こんにちは**世界**',
    start: 7,
    end: 9,
    direction: 'backward',
  })

  // 2. Shift+Tab to Bold and activate with Space at collapsed caret
  await setSelection(textarea, 0, 0, 'none')
  await page.keyboard.press('Shift+Tab')
  await expect(codeBtn).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(boldBtn).toBeFocused()
  await page.keyboard.press('Space')

  await expect(textarea).toBeFocused()
  await expect.poll(() => readSelection(textarea)).toMatchObject({
    value: '****こんにちは**世界**',
    start: 2,
    end: 2,
  })

  // 3. Shift+Tab to Inline Code and activate with Enter, then with Space
  await textarea.fill('foo bar')
  await setSelection(textarea, 0, 3, 'forward')
  await page.keyboard.press('Shift+Tab')
  await expect(codeBtn).toBeFocused()
  await page.keyboard.press('Enter')

  await expect(textarea).toBeFocused()
  await expect.poll(() => readSelection(textarea)).toEqual({
    value: '`foo` bar',
    start: 1,
    end: 4,
    direction: 'forward',
  })

  await setSelection(textarea, 6, 9, 'forward')
  await page.keyboard.press('Shift+Tab')
  await expect(codeBtn).toBeFocused()
  await page.keyboard.press('Space')

  await expect(textarea).toBeFocused()
  await expect.poll(() => readSelection(textarea)).toEqual({
    value: '`foo` `bar`',
    start: 7,
    end: 10,
    direction: 'forward',
  })

  // 4. Holding Enter on each format button (initial keydown + trusted autoRepeat keydowns) sends nothing
  const cdp = await page.context().newCDPSession(page)
  const holdEnterOn = async (targetBtn: Locator) => {
    await expect(targetBtn).toBeFocused()
    await page.keyboard.down('Enter')
    await expect(textarea).toBeFocused()
    for (let i = 0; i < 4; i++) {
      await cdp.send('Input.dispatchKeyEvent', {
        type: 'keyDown',
        key: 'Enter',
        code: 'Enter',
        text: '\r',
        windowsVirtualKeyCode: 13,
        nativeVirtualKeyCode: 13,
        autoRepeat: true,
      })
    }
    await page.keyboard.up('Enter')
  }

  await textarea.fill('hold bold')
  await setSelection(textarea, 5, 9, 'forward')
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Shift+Tab')
  await holdEnterOn(boldBtn)
  await expect(main.getByRole('article')).toHaveCount(0)
  await expect.poll(() => readSelection(textarea)).toEqual({
    value: 'hold **bold**',
    start: 7,
    end: 11,
    direction: 'forward',
  })

  await textarea.fill('hold code')
  await setSelection(textarea, 5, 9, 'forward')
  await page.keyboard.press('Shift+Tab')
  await holdEnterOn(codeBtn)
  await expect(main.getByRole('article')).toHaveCount(0)
  await expect.poll(() => readSelection(textarea)).toEqual({
    value: 'hold `code`',
    start: 6,
    end: 10,
    direction: 'forward',
  })

  // 5. Deliberate fresh Enter still sends the draft
  await page.keyboard.press('Enter')
  const article = main.getByRole('article').first()
  await expect(article).toBeVisible()
  await expect(article.locator('code.ui-message-body__inline-code')).toHaveText('code')
})

test('Composer format buttons (#1609): holding Enter on Bold and Tabbing to 送信 sends nothing, then fresh Enter on 送信 sends', async ({
  page,
}) => {
  const org = await signInOwner(page.request)
  const channel = await createChannel(page.request, org, `cfmt-send-${crypto.randomUUID().slice(0, 8)}`)

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

  const main = page.locator('#main-content')
  const textarea = main.locator('textarea[name="body"]')
  const boldBtn = main.getByRole('button', { name: '太字にする', exact: true })
  const sendBtn = main.getByRole('button', { name: '送信', exact: true })

  await textarea.fill('hold send')
  await setSelection(textarea, 5, 9, 'forward')
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Shift+Tab')
  await expect(boldBtn).toBeFocused()

  const cdp = await page.context().newCDPSession(page)
  await page.keyboard.down('Enter')
  await expect(textarea).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(sendBtn).toBeFocused()
  for (let i = 0; i < 4; i++) {
    await cdp.send('Input.dispatchKeyEvent', {
      type: 'keyDown',
      key: 'Enter',
      code: 'Enter',
      text: '\r',
      windowsVirtualKeyCode: 13,
      nativeVirtualKeyCode: 13,
      autoRepeat: true,
    })
  }
  await page.keyboard.up('Enter')

  await expect(sendBtn).toBeFocused()
  await expect(main.getByRole('article')).toHaveCount(0)
  await expect(textarea).toHaveValue('hold **send**')

  await page.keyboard.press('Enter')
  await expect(textarea).toHaveValue('')
  const confirmed = main
    .locator('article[data-focusable="true"]')
    .filter({ has: page.locator('strong', { hasText: 'send' }) })
  await expect(confirmed).toHaveCount(1)
  await expect(confirmed.locator('strong')).toHaveText('send')
})

test('Composer format buttons (#1609): production draft isolation across main, Topic, Reply and DM, plus real formatted send and render', async ({
  page,
  browser,
  baseURL,
}) => {
  const org = await signInOwner(page.request)
  const channelName = `cfmt-iso-${crypto.randomUUID().slice(0, 8)}`
  const channel = await createChannel(page.request, org, channelName)

  // Seed one root message for Reply panel and one Topic message
  const rootRes = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
      data: { client_message_id: crypto.randomUUID(), body: '返信テストの親メッセージ' },
    }),
  )
  expect(rootRes.status()).toBe(201)

  const topicRes = await secretSafe(() =>
    page.request.post(`/api/v1/orgs/${org}/channels/${channel.id}/messages`, {
      data: {
        client_message_id: crypto.randomUUID(),
        topic_name: '書式トピック',
        body: 'トピック最初の投稿',
      },
    }),
  )
  expect(topicRes.status()).toBe(201)

  // Invite a peer and open a DM
  const peerContext = await browser.newContext({ baseURL })
  const peerName = `DM相手-${crypto.randomUUID().slice(0, 6)}`
  try {
    const peerId = await inviteMember(page.request, peerContext.request, org, peerName)
    const dmRes = await secretSafe(() =>
      page.request.post(`/api/v1/orgs/${org}/dms`, { data: { member_id: peerId } }),
    )
    expect(dmRes.ok()).toBe(true)
  } finally {
    await peerContext.close()
  }

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.goto(`/o/${org}/c/${channel.id}`)
  await expect(page.getByTestId('live-status')).toHaveAttribute('data-live', 'true')

  const main = page.locator('#main-content')
  const panel = page.locator('#panel-content')
  const mainTextarea = main.locator('textarea[name="body"]')
  const mainBoldBtn = main.getByRole('button', { name: '太字にする', exact: true })
  const mainCodeBtn = main.getByRole('button', { name: 'インラインコードにする', exact: true })

  // 1. Format draft in Main timeline Composer
  await mainTextarea.fill('main draft')
  await setSelection(mainTextarea, 0, 4, 'forward')
  await mainBoldBtn.click()
  await expect(mainTextarea).toHaveValue('**main** draft')

  // 2. Open Reply panel and format draft in Reply Composer
  const rootRow = main.getByRole('article').filter({ hasText: '返信テストの親メッセージ' })
  await expect(rootRow).toBeVisible()
  await rootRow.focus()
  await page.keyboard.press('R')
  await expect(panel).toBeVisible()

  const replyTextarea = panel.locator('textarea[name="body"]')
  const replyCodeBtn = panel.getByRole('button', { name: 'インラインコードにする', exact: true })
  await replyTextarea.fill('reply draft')
  await setSelection(replyTextarea, 0, 5, 'forward')
  await replyCodeBtn.click()
  await expect(replyTextarea).toHaveValue('`reply` draft')

  // 3. Open Topic view and format draft in Topic Composer
  const topicSummary = main.locator('button[data-topic-id]').filter({ hasText: '書式トピック' })
  await expect(topicSummary).toBeVisible()
  await topicSummary.click()
  await expect(main.locator('h1')).toContainText('書式トピック')

  await expect(mainTextarea).toHaveValue('')
  await mainTextarea.fill('topic draft')
  await setSelection(mainTextarea, 0, 5, 'forward')
  await mainBoldBtn.click()
  await expect(mainTextarea).toHaveValue('**topic** draft')

  // 4. Switch to DM via sidebar and format draft in DM Composer
  const dmButton = page.locator('nav').getByRole('button', { name: new RegExp(peerName) })
  await expect(dmButton).toBeVisible()
  await dmButton.click()
  await expect(main.locator('h1')).toContainText(peerName)

  await expect(mainTextarea).toHaveValue('')
  await mainTextarea.fill('dm draft')
  await setSelection(mainTextarea, 0, 2, 'forward')
  await mainCodeBtn.click()
  await expect(mainTextarea).toHaveValue('`dm` draft')

  // 5. Switch back through Main, Topic, Reply, and DM and verify every formatted draft stayed isolated
  const channelButton = page.locator('nav').getByRole('button', { name: new RegExp(channelName) })
  await channelButton.click()
  await expect(main.locator('h1')).toContainText(channelName)
  await expect(mainTextarea).toHaveValue('**main** draft')

  await main.locator('button[data-topic-id]').filter({ hasText: '書式トピック' }).click()
  await expect(main.locator('h1')).toContainText('書式トピック')
  await expect(mainTextarea).toHaveValue('**topic** draft')

  await channelButton.click()
  await expect(main.locator('h1')).toContainText(channelName)
  await expect(mainTextarea).toHaveValue('**main** draft')

  const rootRowAgain = main.getByRole('article').filter({ hasText: '返信テストの親メッセージ' })
  await rootRowAgain.focus()
  await page.keyboard.press('R')
  await expect(panel.locator('textarea[name="body"]')).toHaveValue('`reply` draft')

  await dmButton.click()
  await expect(main.locator('h1')).toContainText(peerName)
  await expect(mainTextarea).toHaveValue('`dm` draft')

  // 6. Format a draft with both buttons and send through the normal send path, asserting <strong> and <code> in the confirmed Message
  await channelButton.click()
  await expect(main.locator('h1')).toContainText(channelName)
  await mainTextarea.fill('重要 snippet')
  await setSelection(mainTextarea, 0, 2, 'forward')
  await mainBoldBtn.click()
  await expect(mainTextarea).toHaveValue('**重要** snippet')

  await setSelection(mainTextarea, 7, 14, 'forward')
  await mainCodeBtn.click()
  await expect(mainTextarea).toHaveValue('**重要** `snippet`')

  await main.getByRole('button', { name: '送信', exact: true }).click()
  await expect(mainTextarea).toHaveValue('')

  const confirmed = main
    .locator('article[data-focusable="true"]')
    .filter({ has: page.locator('strong', { hasText: '重要' }) })
    .filter({ has: page.locator('code', { hasText: 'snippet' }) })
  await expect(confirmed).toHaveCount(1)
  await expect(confirmed.locator('strong')).toHaveText('重要')
  await expect(confirmed.locator('code')).toHaveText('snippet')
})
