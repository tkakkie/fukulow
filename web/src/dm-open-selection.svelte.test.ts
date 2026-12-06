import { mount, unmount } from 'svelte'
import { expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { Dm, Identity } from './api'
import { channelsAdapter } from './channels.svelte'
import { dm } from './dm-test-helpers'
import type { DmsApi } from './dms'
import { dmsAdapter } from './dms.svelte'
import { createMembers } from './members'
import { membersAdapter } from './members.svelte'
import { createNavigation, type NavigationBrowser } from './navigation'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import { buttonsByText, installMiniDom } from './svelte-dom-test-helpers'
import { deferred } from './topic-test-helpers'
import { topicsAdapter } from './topics.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom()
const ORG = '00000000-0000-4000-8000-000000000001'
const CHANNEL = '00000000-0000-4000-8000-000000000010'
const DM = '00000000-0000-4000-8000-000000000030'
const historyGeneration = record(1).history_generation
const denied = { allowed: false }
const organization: Identity = {
  member: { id: 'me', name: '自分', role: 'member' },
  organization: { organization_id: ORG, name: '組織', capabilities: {
    can_invite: denied, can_create_channels: denied, can_deactivate_members: denied, can_manage_roles: denied,
  } },
}

it.each([false, true])('opening a DM from the Member list navigates away from the Channel in the URL (fenced by its own notice: %s)', async fenced => {
  vi.useFakeTimers()
  dom.win.innerWidth = 1280
  const net = fakeNetwork()
  const row = dm(DM, { peer: { id: 'peer', name: '相手', active: true } })
  const opened = deferred<ReturnType<typeof ok<Dm>>>()
  const open = vi.fn(() => opened.promise)
  const list = vi.fn<DmsApi['list']>(async query =>
    ok({ history_generation: historyGeneration, dms: query.channel_id ? [row] : [], next_cursor: null }))
  const raw = createSession({ organizationId: ORG, selfId: 'me', onEnded: () => {}, ...net.options('me'), dmsApi: {
    list,
    changes: async ({ lane }) => ok({ dms: [], next_cursor: lane, caught_up: true }),
    open,
  } })
  net.socket.onReady()
  net.lists[0]!.resolve(ok({ history_generation: historyGeneration, channels: [channel(CHANNEL, 'general')] }))
  const members = createMembers(ORG, vi.fn(), vi.fn(), {
    listMembers: async () => ok({ members: [{ id: 'peer', name: '相手', role: 'member' }] }),
    lookupAuthors: async () => ok({ identities: [] }),
    changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
  })
  await members.load()
  const location = { href: `/o/${ORG}/c/${CHANNEL}` }
  const write = (_state: unknown, _title: string, url: string) => { location.href = url }
  const navigation = createNavigation({
    location, history: { state: null, pushState: write, replaceState: write },
    innerWidth: 1280, addEventListener() {}, removeEventListener() {},
  } as unknown as NavigationBrowser)
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const instance = mount(Workspace, { target: host as unknown as Element, props: {
    navigation, organization, selectedOrganizationId: ORG, members: membersAdapter(members),
    session: { channels: channelsAdapter(raw.channels), sync: syncAdapter(raw.sync), dms: dmsAdapter(raw.dms),
      topics: (id: string) => topicsAdapter(raw.topics, id), close: raw.close },
  } })
  try {
    await settle()
    net.socket.onEvent({ type: 'activity_ready' })
    await vi.advanceTimersByTimeAsync(1000)
    await settle()
    buttonsByText(host, 'ダイレクトメッセージを開く')[0]!.click()
    await settle()
    expect(open).toHaveBeenCalledOnce()
    if (fenced) {
      net.socket.onEvent({ type: 'dm_list_changed' })
      await vi.advanceTimersByTimeAsync(1000)
    }
    list.mockClear()
    opened.resolve(ok(row))
    await vi.advanceTimersByTimeAsync(0)
    await settle()
    // Only a fenced open re-reads its DM by id before navigating.
    expect(list.mock.calls.filter(([query]) => query.channel_id)).toHaveLength(fenced ? 1 : 0)
    expect(raw.channels.get().selectedId).toBe(DM)
    expect(location.href).toBe(`/o/${ORG}/c/${DM}`)
  } finally {
    await unmount(instance)
    navigation.destroy(); raw.close(); members.close(); host.remove()
    vi.useRealTimers()
  }
})
