import { mount, unmount } from 'svelte'
import { afterEach, expect, it, vi } from 'vitest'
import { settle } from './adapter-test-helpers.svelte'
import { sectionsAdapter } from './sections.svelte'
import { advance, client, database, http, ok, row } from './sections-test-helpers'
import { buttonsByText, installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'
import { createTopicWorkspaceNavigation, createTopicWorkspaceSession } from './topic-workspace-test-helpers'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom()
const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!()
  vi.useRealTimers()
  dom.doc.body.innerHTML = ''
})

function openWorkspace(c: ReturnType<typeof client>, org = 'org') {
  const { navigation } = createTopicWorkspaceNavigation(`http://localhost/o/${org}/c/A?panel=overview`)
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const instance = mount(Workspace, {
    target: host as unknown as Element,
    props: {
      navigation,
      selectedOrganizationId: org,
      session: {
        ...createTopicWorkspaceSession(c.session),
        sections: sectionsAdapter(c.sections),
        unread: id => unreadAdapter(c.session.unread, id),
      },
    },
  })
  cleanups.push(() => { navigation.destroy(); return unmount(instance) })
  return host
}

it('mutes from 概要 and keeps the badge count and Mention when another tab receives sections_changed', async () => {
  vi.useFakeTimers()
  const db = database()
  db.rows = [row('A', { name: 'general', mention_unread_count: 1 })]
  const caller = client(db)
  const otherTab = client(db)
  cleanups.push(() => { caller.session.close(); otherTab.session.close() })
  await caller.ready()
  await otherTab.ready()
  const first = openWorkspace(caller)
  const second = openWorkspace(otherTab)
  await settle()

  caller.sectionsApi.setChannelMuted.mockImplementationOnce(async (_channel, muted) => {
    db.layout = { ...db.layout, generation: '2', muted_channel_ids: muted ? ['A'] : [] }
    return ok(undefined)
  })
  const rowSelector = '[data-channel-id="A"] .ui-list-row'
  const secondRow = second.querySelector(rowSelector)!
  expect(secondRow.querySelector('[aria-label="未読 3件"]')).not.toBeNull()
  expect(secondRow.querySelector('[aria-label="メンションあり"]')?.textContent?.trim()).toBe('@')
  buttonsByText(first, 'ミュート')[0]!.click()
  await advance()
  await settle()
  expect(caller.sectionsApi.setChannelMuted).toHaveBeenCalledWith('A', true, expect.any(AbortSignal))
  expect(buttonsByText(first, 'ミュートを解除')).toHaveLength(1)
  expect(secondRow.querySelector('[aria-label="ミュート中"]')).toBeNull()

  otherTab.event({ type: 'sections_changed', generation: '2' })
  await advance()
  await settle()
  expect(secondRow.querySelector('.ui-badge--muted-unread[role="img"]')?.getAttribute('aria-label')).toBe('未読 3件（ミュート中）')
  expect(secondRow.querySelector('.ui-badge--muted-unread')?.textContent?.trim()).toBe('3')
  expect(secondRow.querySelector('[role="img"][aria-label="ミュート中"]')).not.toBeNull()
  expect(secondRow.querySelector('.ui-badge--mention')?.textContent?.trim()).toBe('@')
  expect(buttonsByText(second, 'ミュートを解除')).toHaveLength(1)

  otherTab.sectionsApi.setChannelMuted.mockImplementationOnce(async () => {
    db.layout = { ...db.layout, generation: '3', muted_channel_ids: [] }
    return ok(undefined)
  })
  const paletteButton = second.querySelectorAll('button').find(el => el.getAttribute('aria-label')?.startsWith('コマンドパレットを開く'))!
  paletteButton.click()
  await settle()
  const option = second.querySelectorAll('[role="option"]').find(el => el.textContent?.trim() === 'ミュートを解除')
  expect(option).toBeDefined()
  const input = second.querySelector('input[role="combobox"]')!
  input.value = 'ミュート'
  input.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
  await settle()
  input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
  await advance()
  await settle()
  expect(otherTab.sectionsApi.setChannelMuted).toHaveBeenCalledWith('A', false, expect.any(AbortSignal))
  expect(secondRow.querySelector('[aria-label="ミュート中"]')).toBeNull()
  expect(secondRow.querySelector('.ui-badge--unread')?.getAttribute('aria-label')).toBe('未読 3件')
  expect(first.querySelector(`${rowSelector} [aria-label="ミュート中"]`)).not.toBeNull()

  caller.event({ type: 'sections_changed', generation: '3' })
  await advance()
  await settle()
  expect(first.querySelector(`${rowSelector} [aria-label="ミュート中"]`)).toBeNull()

  otherTab.sectionsApi.setChannelMuted.mockResolvedValueOnce(http(503, 'lock_contention'))
  buttonsByText(second, 'ミュート')[0]!.click()
  await settle()
  const transient = second.querySelectorAll('[role="alert"]')
  expect(transient.filter(el => el.textContent?.includes('他の更新と重なった'))).toHaveLength(1)
  expect(transient.filter(el => el.textContent?.includes('このチャンネルはミュートできません。'))).toHaveLength(0)

  otherTab.sectionsApi.setChannelMuted.mockResolvedValueOnce(http(409, 'channel_archived'))
  buttonsByText(second, 'ミュート')[0]!.click()
  await settle()
  expect(otherTab.sectionsApi.setChannelMuted).toHaveBeenLastCalledWith('A', true, expect.any(AbortSignal))
  const alerts = second.querySelectorAll('[role="alert"]')
  expect(alerts.filter(el => el.textContent?.includes('このチャンネルはミュートできません。'))).toHaveLength(1)
})

it('switching Organizations never reuses mute state for the same Channel id', async () => {
  vi.useFakeTimers()
  const dbA = database()
  dbA.layout = { ...dbA.layout, muted_channel_ids: ['A'] }
  const first = client(dbA, { organizationId: 'first' })
  const second = client(database(), { organizationId: 'second' })
  cleanups.push(() => { first.session.close(); second.session.close() })
  await first.ready()
  await second.ready()

  const { navigation } = createTopicWorkspaceNavigation('http://localhost/o/first/c/A?panel=overview')
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const model = (c: typeof first) => ({
    ...createTopicWorkspaceSession(c.session),
    sections: sectionsAdapter(c.sections),
    unread: (id: string) => unreadAdapter(c.session.unread, id),
  })
  const orgs = { first: model(first), second: model(second) }
  let org = $state<'first' | 'second'>('first')
  const instance = mount(Workspace, {
    target: host as unknown as Element,
    props: { navigation, get selectedOrganizationId() { return org }, get session() { return orgs[org] } },
  })
  cleanups.push(() => { navigation.destroy(); return unmount(instance) })
  await settle()
  const icon = () => host.querySelector('[data-channel-id="A"] [aria-label="ミュート中"]')
  expect(icon()).not.toBeNull()
  org = 'second'
  await settle()
  expect(host.querySelector('[data-channel-id="A"]')).not.toBeNull()
  expect(icon()).toBeNull()
  org = 'first'
  await settle()
  expect(icon()).not.toBeNull()
})
