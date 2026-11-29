import { mount, unmount } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as api from './api'
import type { DisplayIdentity, listMembers, lookupAuthors, Member, MemberList, Result } from './api'
import { watchAuthorScope } from './author-lookup-scope'
import { FIRST_DISPLAY_AUTHORS_TIMEOUT_MS } from './authors'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { channelsAdapter } from './channels.svelte'
import { createChannelMembers } from './channel-members'
import { createMembers, watchMemberAccess } from './members'
import { membersAdapter } from './members.svelte'
import { createNavigation, type NavigationBrowser } from './navigation'
import { navigationTargetsAdapter } from './navigation-targets.svelte'
import { createSession } from './session'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'
import { installMiniDom, MiniElement, queryAll } from './svelte-dom-test-helpers'

const dom = installMiniDom()
const historyGeneration = '00000000-0000-4000-8000-000000000515'

afterEach(() => vi.useRealTimers())

function makeNavigation(initialHref: string) {
  let href = initialHref
  return createNavigation({
    location: { get href() { return href } },
    history: {
      state: null,
      pushState(_s: unknown, _t: string, url: string) { href = url },
      replaceState(_s: unknown, _t: string, url: string) { href = url },
    },
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
  } as unknown as NavigationBrowser)
}

function makeWorkspace(options: {
  organizationId?: string
  initialHref?: string
  timelines?: Record<string, Result<api.TimelinePage>>
  listMembers?: typeof listMembers
  lookupAuthors?: typeof lookupAuthors
  role?: api.Role
  onannounce?: (msg: string) => void
  firstDisplayTimeoutMs?: number
}) {
  const organizationId = options.organizationId ?? 'org-1'
  const net = fakeNetwork()
  const self: Member = { id: 'me', name: '自分', role: options.role ?? 'member' }
  if (options.timelines) {
    Object.assign(net.timelines, options.timelines)
  }
  const rawSession = createSession({
    selfId: self.id,
    organizationId,
    initialRole: self.role,
    onEnded: vi.fn(),
    ...net.options(self.id),
  })
  const listMembersFn = options.listMembers ?? vi.fn<typeof listMembers>(async () => ok({ members: [self] }))
  const lookupAuthorsFn = options.lookupAuthors ?? vi.fn<typeof lookupAuthors>(async () => ok({ identities: [] }))
  const memberController = createMembers(organizationId, vi.fn(), vi.fn(), {
    listMembers: listMembersFn,
    lookupAuthors: lookupAuthorsFn,
    changeRole: vi.fn(),
    deactivateMember: vi.fn(),
    createInvite: vi.fn(),
    firstDisplayTimeoutMs: options.firstDisplayTimeoutMs,
    baseUrl: () => '',
  }, rawSession.memberListAccess)
  rawSession.holdActivity('members', memberController.activityTarget)
  const stopAuthorScope = watchAuthorScope(rawSession.channels, rawSession.sync, memberController.authors)
  const stopRefresh = watchMemberAccess(rawSession.channels, rawSession.sync, reason => {
    if (reason === 'access') memberController.activityTarget.invalidate('access')
    else void memberController.refreshIfActive()
  })
  const channelMembers = createChannelMembers(organizationId, 'c1', vi.fn(), {
    ...api,
    listChannelMembers: async () => ok({ members: [{ ...self, manager: false }] }),
  })
  const sessionModel = {
    channels: channelsAdapter(rawSession.channels),
    sync: syncAdapter(rawSession.sync),
    topics: (id: string) => topicsAdapter(rawSession.topics, id),
    unread: (id: string) => unreadAdapter(rawSession.unread, id),
    navigationTargets: navigationTargetsAdapter(rawSession.navigationTargets),
    channelMembers: vi.fn(() => channelMembers),
    close: rawSession.close,
  }
  const navigation = makeNavigation(options.initialHref ?? `/o/${organizationId}/c/c1`)
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const instance = mount(Workspace, {
    target: host as unknown as Element,
    props: {
      navigation,
      session: sessionModel,
      selectedOrganizationId: organizationId,
      members: membersAdapter(memberController),
      organization: {
        member: self,
        organization: {
          organization_id: organizationId,
          name: 'Acme',
          capabilities: {
            can_create_channels: { allowed: self.role !== 'guest' },
            can_invite: { allowed: false },
            can_deactivate_members: { allowed: false },
            can_manage_roles: { allowed: false },
          },
        },
      },
      onannounce: options.onannounce,
    },
  })
  return {
    net,
    rawSession,
    host,
    navigation,
    memberController,
    listMembersFn,
    lookupAuthorsFn,
    async cleanup() {
      stopAuthorScope()
      stopRefresh()
      navigation.destroy()
      await unmount(instance)
      memberController.close()
      channelMembers.close()
      rawSession.close()
    },
  }
}

describe('First-display bodies before author names (#1181)', () => {
  it('updates sender labels in place after the short first-display wait without remounting rows, moving focus or emitting relabel announcements', async () => {
    vi.useFakeTimers()
    const finishes: Array<(result: Result<{ identities: DisplayIdentity[] }>) => void> = []
    const lookupAuthorsFn = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishes.push(resolve) }))
    const listMembersFn = vi.fn<typeof listMembers>(() => new Promise(() => {}))
    const announcements: string[] = []
    const msg1 = { ...record(1, 'c1'), sender: 'alice', body: '最初の本文' }
    const msg2 = { ...record(2, 'c1'), sender: 'bob', body: '退会者の本文' }
    const w = makeWorkspace({
      timelines: {
        c1: ok({
          history_generation: historyGeneration,
          as_of_seq: 2,
          has_more: false,
          items: [
            { kind: 'message', message: msg1 },
            { kind: 'message', message: msg2 },
          ],
        }),
      },
      listMembers: listMembersFn,
      lookupAuthors: lookupAuthorsFn,
      onannounce: msg => announcements.push(msg),
    })
    try {
      w.net.socket.onReady()
      w.net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('c1', 'general')] }))
      await settle()
      w.net.subscribed('c1', 2)
      await settle()

      // Short wait holds rows before deadline, then releases bodies with メンバー placeholders.
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS - 1)
      expect(w.host.querySelector('.timeline-list .timeline-list__item')).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      await settle()

      const itemsBefore = queryAll(w.host, '.timeline-list .timeline-list__item')
      const articlesBefore = queryAll(w.host, '.timeline-list article.ui-message-row')
      const headersBefore = queryAll(w.host, '.timeline-list .ui-message-row__meta')
      const sendersBefore = queryAll(w.host, '.timeline-list .ui-message-row__sender')
      expect(itemsBefore).toHaveLength(2)
      expect(headersBefore).toHaveLength(2)
      expect(sendersBefore.map(el => el.textContent)).toEqual(['メンバー', 'メンバー'])
      expect(w.host.querySelector('.timeline-list')?.textContent).toContain('最初の本文')

      const scrollEl = w.host.querySelector('#main-content .timeline-scroll') as MiniElement
      scrollEl.scrollTop = 100
      articlesBefore[0].focus()
      expect(dom.doc.activeElement).toBe(articlesBefore[0])
      // Clear initial view-change announcement so only post-display announcements are observed.
      announcements.length = 0

      // Resolve author names: labels update in place without remounting rows, shifting focus/scroll or emitting relabel announcements.
      finishes[0](ok({
        identities: [
          { id: 'alice', name: 'アリス', deactivated: false },
          { id: 'bob', name: 'ボブ', deactivated: true },
        ],
      }))
      await settle()
      await vi.advanceTimersByTimeAsync(2_000)

      const itemsAfter = queryAll(w.host, '.timeline-list .timeline-list__item')
      const articlesAfter = queryAll(w.host, '.timeline-list article.ui-message-row')
      const headersAfter = queryAll(w.host, '.timeline-list .ui-message-row__meta')
      const sendersAfter = queryAll(w.host, '.timeline-list .ui-message-row__sender')
      expect(sendersAfter.map(el => el.textContent)).toEqual(['アリス', 'ボブ（無効）'])
      expect(itemsAfter[0]).toBe(itemsBefore[0])
      expect(itemsAfter[1]).toBe(itemsBefore[1])
      expect(articlesAfter[0]).toBe(articlesBefore[0])
      expect(articlesAfter[1]).toBe(articlesBefore[1])
      expect(headersAfter[0]).toBe(headersBefore[0])
      expect(headersAfter[1]).toBe(headersBefore[1])
      expect(sendersAfter[0]).toBe(sendersBefore[0])
      expect(sendersAfter[1]).toBe(sendersBefore[1])
      expect(dom.doc.activeElement).toBe(articlesBefore[0])
      expect(scrollEl.scrollTop).toBe(100)
      expect(announcements).toEqual([])

      // A subsequent live Message from an unknown author still waits for its lookup and announces once without relabel churn.
      const liveMsg = { ...record(3, 'c1'), sender: 'carol', body: 'ライブ本文' }
      w.net.event({ type: 'message', kind: 'create', seq: 3, message: liveMsg })
      await settle()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(announcements).toEqual([])
      finishes.at(-1)!(ok({ identities: [{ id: 'carol', name: 'キャロル', deactivated: false }] }))
      await settle()
      await vi.advanceTimersByTimeAsync(2_000)
      expect(announcements).toEqual(['キャロル: ライブ本文'])
    } finally { await w.cleanup() }
  })

  it('denies private Channel non-member timeline without showing bodies or calling author lookup', async () => {
    vi.useFakeTimers()
    const lookupAuthorsFn = vi.fn<typeof lookupAuthors>(async () => ok({ identities: [] }))
    const w = makeWorkspace({
      initialHref: '/o/org-1/c/c-private',
      timelines: {
        'c-private': { ok: false, kind: 'http', status: 404, error: 'channel_not_found' },
      },
      lookupAuthors: lookupAuthorsFn,
    })
    w.net.pages['c-private'] = { ok: false, kind: 'http', status: 404, error: 'channel_not_found' }
    try {
      w.net.socket.onReady()
      w.net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('c1', 'general')] }))
      await settle()
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS + 10)
      await settle()

      expect(w.host.querySelector('.timeline-list .timeline-list__item')).toBeNull()
      expect(w.host.textContent).toContain('このチャンネルは利用できません')
      expect(lookupAuthorsFn).not.toHaveBeenCalled()
    } finally { await w.cleanup() }
  })

  it('fences late pre-revoke author lookup when Channel access is revoked while away', async () => {
    vi.useFakeTimers()
    const finishes: Array<(result: Result<{ identities: DisplayIdentity[] }>) => void> = []
    const lookupAuthorsFn = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishes.push(resolve) }))
    const listMembersFn = vi.fn<typeof listMembers>(() => new Promise(() => {}))
    const w = makeWorkspace({
      timelines: {
        c1: ok({
          history_generation: historyGeneration,
          as_of_seq: 1,
          has_more: false,
          items: [{ kind: 'message', message: { ...record(1, 'c1'), sender: 'alice', body: '非公開本文' } }],
        }),
        c2: ok({
          history_generation: historyGeneration,
          as_of_seq: 1,
          has_more: false,
          items: [{ kind: 'message', message: { ...record(1, 'c2'), sender: 'me', body: '別チャンネル' } }],
        }),
      },
      listMembers: listMembersFn,
      lookupAuthors: lookupAuthorsFn,
    })
    try {
      w.net.socket.onReady()
      w.net.lists[0].resolve(ok({
        history_generation: historyGeneration,
        channels: [{ ...channel('c1', 'secret'), visibility: 'private' }, channel('c2', 'general')],
      }))
      await settle()
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS)
      await settle()
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['メンバー'])
      expect(lookupAuthorsFn).toHaveBeenCalledTimes(1)

      // Switch away to c2, then revoke c1 while away.
      w.navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: 'c2' })
      await settle()
      w.net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
      await settle()

      // Pre-revoke lookup from c1 arrives late and must be fenced.
      finishes[0](ok({ identities: [{ id: 'alice', name: '秘密のアリス', deactivated: false }] }))
      await settle()
      expect(w.memberController.authors.get().has('alice')).toBe(false)
    } finally { await w.cleanup() }
  })

  it('rejects pre-revoke author lookup after revoke then re-grant while accepting the post-regrant lookup', async () => {
    vi.useFakeTimers()
    const finishes: Array<(result: Result<{ identities: DisplayIdentity[] }>) => void> = []
    const lookupAuthorsFn = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishes.push(resolve) }))
    const listMembersFn = vi.fn<typeof listMembers>(() => new Promise(() => {}))
    const w = makeWorkspace({
      timelines: {
        c1: ok({
          history_generation: historyGeneration,
          as_of_seq: 1,
          has_more: false,
          items: [{ kind: 'message', message: { ...record(1, 'c1'), sender: 'alice', body: '再付与テスト' } }],
        }),
      },
      listMembers: listMembersFn,
      lookupAuthors: lookupAuthorsFn,
    })
    try {
      w.net.socket.onReady()
      w.net.lists[0].resolve(ok({
        history_generation: historyGeneration,
        channels: [{ ...channel('c1', 'private-room'), visibility: 'private' }],
      }))
      await settle()
      w.net.subscribed('c1', 1)
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS)
      await settle()
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['メンバー'])
      expect(lookupAuthorsFn).toHaveBeenCalledTimes(1)

      // Revoke c1 access (C9), then re-grant and explicitly re-select c1.
      w.net.event({ type: 'channel_access_lost', channel_id: 'c1' })
      await settle()
      expect(w.host.textContent).toContain('このチャンネルは利用できません')

      w.rawSession.channels.select('c1')
      await settle()
      w.net.subscribed('c1', 1)
      await settle()
      expect(lookupAuthorsFn).toHaveBeenCalledTimes(2)

      // Late pre-revoke response must be rejected; label stays メンバー.
      finishes[0](ok({ identities: [{ id: 'alice', name: '旧アリス', deactivated: false }] }))
      await settle()
      expect(w.memberController.authors.get().has('alice')).toBe(false)
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['メンバー'])

      // Post-regrant response is accepted and updates the label in place.
      finishes[1](ok({ identities: [{ id: 'alice', name: '新アリス', deactivated: false }] }))
      await settle()
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['新アリス'])
    } finally { await w.cleanup() }
  })

  it('enforces Guest directory bounds and deactivated author labels when names arrive after first display', async () => {
    vi.useFakeTimers()
    let finishLookup!: (result: Result<{ identities: DisplayIdentity[] }>) => void
    const lookupAuthorsFn = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishLookup = resolve }))
    let finishDirectory!: (result: Result<MemberList>) => void
    const listMembersFn = vi.fn<typeof listMembers>(() => new Promise(resolve => { finishDirectory = resolve }))
    const w = makeWorkspace({
      role: 'guest',
      timelines: {
        c1: ok({
          history_generation: historyGeneration,
          as_of_seq: 3,
          has_more: false,
          items: [
            { kind: 'message', message: { ...record(1, 'c1'), sender: 'alice', body: '共有メンバー' } },
            { kind: 'message', message: { ...record(2, 'c1'), sender: 'bob', body: '退会済み著者' } },
            { kind: 'message', message: { ...record(3, 'c1'), sender: 'hidden', body: '非公開メンバー' } },
          ],
        }),
      },
      listMembers: listMembersFn,
      lookupAuthors: lookupAuthorsFn,
    })
    try {
      w.net.socket.onReady()
      w.net.lists[0].resolve(ok({
        history_generation: historyGeneration,
        channels: [{ ...channel('c1', 'guest-room'), visibility: 'private' }],
      }))
      await settle()
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS)
      await settle()
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual([
        'メンバー',
        'メンバー',
        'メンバー',
      ])

      // Server returns only Guest-authorized identities (omitting hidden, plus an unsolicited id that must be ignored).
      finishLookup(ok({
        identities: [
          { id: 'alice', name: 'アリス', deactivated: false },
          { id: 'bob', name: 'ボブ', deactivated: true },
          { id: 'unsolicited', name: '未要求メンバー', deactivated: false },
        ],
      }))
      await settle()
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual([
        'アリス',
        'ボブ（無効）',
        'メンバー',
      ])
      expect(w.memberController.authors.get().has('hidden')).toBe(false)
      expect(w.memberController.authors.get().has('unsolicited')).toBe(false)

      // Deferred Guest directory load contains only shared grantees (self + alice); hidden remains メンバー and bob keeps （無効）.
      await vi.advanceTimersByTimeAsync(1)
      finishDirectory(ok({
        members: [
          { id: 'me', name: '自分', role: 'guest' },
          { id: 'alice', name: 'アリス', role: 'member' },
        ],
      }))
      await settle()
      expect(queryAll(w.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual([
        'アリス',
        'ボブ（無効）',
        'メンバー',
      ])
    } finally { await w.cleanup() }
  })

  it('fences late author lookup from a previous Organization after switching Organizations', async () => {
    vi.useFakeTimers()
    let finishOrgA!: (result: Result<{ identities: DisplayIdentity[] }>) => void
    const lookupOrgA = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishOrgA = resolve }))
    const orgA = makeWorkspace({
      organizationId: 'org-a',
      initialHref: '/o/org-a/c/c1',
      timelines: {
        c1: ok({
          history_generation: historyGeneration,
          as_of_seq: 1,
          has_more: false,
          items: [{ kind: 'message', message: { ...record(1, 'c1'), sender: 'alice', body: '組織A' } }],
        }),
      },
      listMembers: vi.fn<typeof listMembers>(() => new Promise(() => {})),
      lookupAuthors: lookupOrgA,
    })
    let orgB: ReturnType<typeof makeWorkspace> | null = null
    try {
      orgA.net.socket.onReady()
      orgA.net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('c1', 'org-a-chan')] }))
      await settle()
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS)
      await settle()
      expect(lookupOrgA).toHaveBeenCalledTimes(1)

      // Switch to Organization B (closes Org A workspace/controllers).
      await orgA.cleanup()

      let finishOrgB!: (result: Result<{ identities: DisplayIdentity[] }>) => void
      const lookupOrgB = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishOrgB = resolve }))
      orgB = makeWorkspace({
        organizationId: 'org-b',
        initialHref: '/o/org-b/c/c1',
        timelines: {
          c1: ok({
            history_generation: historyGeneration,
            as_of_seq: 1,
            has_more: false,
            items: [{ kind: 'message', message: { ...record(1, 'c1'), sender: 'alice', body: '組織B' } }],
          }),
        },
        listMembers: vi.fn<typeof listMembers>(() => new Promise(() => {})),
        lookupAuthors: lookupOrgB,
      })
      orgB.net.socket.onReady()
      orgB.net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('c1', 'org-b-chan')] }))
      await settle()
      await vi.advanceTimersByTimeAsync(FIRST_DISPLAY_AUTHORS_TIMEOUT_MS)
      await settle()
      expect(queryAll(orgB.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['メンバー'])

      // Late Org A response arrives after switch and cannot populate Org B.
      finishOrgA(ok({ identities: [{ id: 'alice', name: '組織Aのアリス', deactivated: false }] }))
      await settle()
      expect(queryAll(orgB.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['メンバー'])
      expect(orgB.memberController.authors.get().has('alice')).toBe(false)

      // Org B's own response updates Org B in place.
      finishOrgB(ok({ identities: [{ id: 'alice', name: '組織Bのアリス', deactivated: false }] }))
      await settle()
      expect(queryAll(orgB.host, '.timeline-list .ui-message-row__sender').map(el => el.textContent)).toEqual(['組織Bのアリス'])
    } finally {
      if (orgB) await orgB.cleanup()
    }
  })
})
