import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { channelsAdapter } from './channels.svelte'
import { dmsAdapter } from './dms.svelte'
import { dm } from './dm-test-helpers'
import { createMembers } from './members'
import { membersAdapter } from './members.svelte'
import { createNavigation, type NavigationBrowser } from './navigation'
import { navigationTargetsAdapter } from './navigation-targets.svelte'
import { repliesAdapter } from './replies.svelte'
import { createSession } from './session'
import { installMiniDom, queryAll } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import { replyPage } from './topic-test-helpers'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom()

function makeBrowser(initialUrl: string): NavigationBrowser {
  const stack = [initialUrl]
  let idx = 0
  return {
    location: { get href() { return stack[idx] } },
    history: {
      state: null,
      pushState(_s: unknown, _t: string, url: string) {
        stack.splice(idx + 1)
        stack.push(url)
        idx = stack.length - 1
      },
      replaceState(_s: unknown, _t: string, url: string) {
        stack[idx] = url
      },
    },
    innerWidth: 1280,
    addEventListener() {},
    removeEventListener() {},
  } as unknown as NavigationBrowser
}

function makeOrgIdentity(orgId: string, orgName: string, member: api.Member): api.Identity {
  return {
    member,
    organization: {
      organization_id: orgId,
      name: orgName,
      capabilities: {
        can_create_channels: { allowed: member.role !== 'guest' },
        can_invite: { allowed: member.role === 'owner' || member.role === 'admin' },
        can_manage_roles: { allowed: member.role === 'owner' },
        can_deactivate_members: { allowed: member.role === 'owner' || member.role === 'admin' },
      },
    },
  }
}

function makeWorkspaceSession(raw: ReturnType<typeof createSession>, organizationId: string) {
  const topicsCache = new Map<string, ReturnType<typeof topicsAdapter>>()
  const repliesCache = new Map<string, ReturnType<typeof repliesAdapter>>()
  const unreadCache = new Map<string, ReturnType<typeof unreadAdapter>>()
  return {
    organizationId,
    channels: channelsAdapter(raw.channels),
    sync: syncAdapter(raw.sync),
    topics(id: string) {
      let adapter = topicsCache.get(id)
      if (!adapter) {
        adapter = topicsAdapter(raw.topics, id)
        topicsCache.set(id, adapter)
      }
      return adapter
    },
    replies(id: string) {
      let adapter = repliesCache.get(id)
      if (!adapter) {
        adapter = repliesAdapter(raw.replies, id)
        repliesCache.set(id, adapter)
      }
      return adapter
    },
    unread(id: string) {
      let adapter = unreadCache.get(id)
      if (!adapter) {
        adapter = unreadAdapter(raw.unread, id)
        unreadCache.set(id, adapter)
      }
      return adapter
    },
    navigationTargets: navigationTargetsAdapter(raw.navigationTargets),
    dms: dmsAdapter(raw.dms),
    close: () => raw.close(),
  }
}

describe('Member profile popover DM fencing and reactive Composer-disabled state (#1554)', () => {
  it('navigates to the DM on a current immediate DM open from the popover', async () => {
    const orgId = 'org-cur'
    const chId = 'ch-cur'
    const selfId = '00000000-0000-4000-8000-000000000031'
    const peerId = '00000000-0000-4000-8000-000000000032'
    const msgId = '00000000-0000-4000-8000-000000000801'
    const replyId = '00000000-0000-4000-8000-000000000802'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const peerMember: api.Member = { id: peerId, name: '相手', role: 'member' }
    const msg: api.Message = { ...record(1, chId), id: msgId, sender: peerId, body: '通常メッセージ' }
    const replyMsg: api.Message = {
      ...record(2, chId),
      id: replyId,
      sender: peerId,
      reply_to: msgId,
      reply_root_id: msgId,
      body: '返信メッセージ',
    }

    const net = fakeNetwork()
    net.timelines[chId] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      items: [{ kind: 'message', message: msg }],
    })
    net.timelines['dm-current'] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 0,
      observed_seq: 0,
      has_more: false,
      items: [],
    })

    let resolvePendingDmOpen: ((r: api.Result<api.Dm>) => void) | null = null
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...net.options(selfId),
      repliesApi: {
        listReplyChain: async () => ok(replyPage({
          history_generation: hg,
          as_of_seq: 2,
          observed_seq: 2,
          root_id: msgId,
          messages: [msg, replyMsg],
          has_more: false,
        })),
      },
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => ok({ history_generation: hg, dms: [], next_cursor: null }),
        open: () => new Promise<api.Result<api.Dm>>((resolve) => { resolvePendingDmOpen = resolve }),
      },
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, peerMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'general')] }))
    net.socket.onReady()
    raw.dms.ready()
    await settle()
    net.subscribed(chId, 2)
    await settle()

    const nav = createNavigation(makeBrowser(`/o/${orgId}/c/${chId}?panel=reply:${msgId}`))
    const wsSession = makeWorkspaceSession(raw, orgId)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: wsSession,
        navigation: nav,
        members: membersAdapter(membersCtrl),
        organization: makeOrgIdentity(orgId, '組織Cur', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')
      host.querySelector(`#panel-content [data-message-id="${replyId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)

      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()
      resolvePendingDmOpen!(ok(dm('dm-current', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })))
      await settle()
      flushSync()

      expect(popover()).toBeNull()
      expect(nav.get().target?.organizationId).toBe(orgId)
      expect(nav.get().target?.channelId).toBe('dm-current')
      expect(raw.channels.get().selectedId).toBe('dm-current')
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
    }
  })

  it('navigates to the DM on a current recovered DM open from the popover', async () => {
    vi.useFakeTimers()
    const orgId = 'org-rec-cur'
    const chId = 'ch-rec-cur'
    const selfId = '00000000-0000-4000-8000-000000000035'
    const peerId = '00000000-0000-4000-8000-000000000036'
    const msgId = '00000000-0000-4000-8000-000000000805'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const peerMember: api.Member = { id: peerId, name: '相手', role: 'member' }
    const msg: api.Message = { ...record(1, chId), id: msgId, sender: peerId, body: '復旧ナビゲーション' }

    const net = fakeNetwork()
    net.timelines[chId] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: msg }],
    })
    net.timelines['dm-rec-current'] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 0,
      observed_seq: 0,
      has_more: false,
      items: [],
    })

    let resolvePendingDmOpen: ((r: api.Result<api.Dm>) => void) | null = null
    let dmListResponse: api.Result<api.DmList> = ok({ history_generation: hg, dms: [], next_cursor: null })
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...net.options(selfId),
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => dmListResponse,
        open: () => new Promise<api.Result<api.Dm>>((resolve) => { resolvePendingDmOpen = resolve }),
      },
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, peerMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'general')] }))
    net.socket.onReady()
    raw.dms.ready()
    await vi.advanceTimersByTimeAsync(1000)
    await settle()
    net.subscribed(chId, 1)
    await settle()

    const nav = createNavigation(makeBrowser(`/o/${orgId}/c/${chId}`))
    const wsSession = makeWorkspaceSession(raw, orgId)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: wsSession,
        navigation: nav,
        members: membersAdapter(membersCtrl),
        organization: makeOrgIdentity(orgId, '組織RecCur', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')
      host.querySelector(`[data-message-id="${msgId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()

      resolvePendingDmOpen!({ ok: false, kind: 'http', status: 500, error: 'internal' })
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)
      expect(raw.dms.get().recoveryPeer).toBe(peerId)

      dmListResponse = ok({
        history_generation: hg,
        dms: [dm('dm-rec-current', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })],
        next_cursor: null,
      })
      await vi.advanceTimersByTimeAsync(2000)
      await settle()
      flushSync()

      expect(popover()).toBeNull()
      expect(nav.get().target?.organizationId).toBe(orgId)
      expect(nav.get().target?.channelId).toBe('dm-rec-current')
      expect(raw.channels.get().selectedId).toBe('dm-rec-current')
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
      vi.useRealTimers()
    }
  })

  it('fences late immediate DM successes across Move, Delete, and Organization switch without selecting any Channel', async () => {
    const orgA = 'org-a'
    const orgB = 'org-b'
    const chA = 'ch-a'
    const chB = 'ch-b'
    const selfId = '00000000-0000-4000-8000-000000000041'
    const peerId = '00000000-0000-4000-8000-000000000042'
    const mMoveId = '00000000-0000-4000-8000-000000000811'
    const mDeleteId = '00000000-0000-4000-8000-000000000813'
    const mSwitchId = '00000000-0000-4000-8000-000000000814'
    const destTopic1 = '00000000-0000-4000-8000-000000000891'
    const hg = record(1, chA).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const peerMember: api.Member = { id: peerId, name: '相手', role: 'member' }

    const netA = fakeNetwork()
    const mMove: api.Message = { ...record(1, chA), id: mMoveId, sender: peerId, body: '移動メッセージ1' }
    const mDelete: api.Message = { ...record(2, chA), id: mDeleteId, sender: peerId, body: '削除メッセージ' }
    const mSwitch: api.Message = { ...record(3, chA), id: mSwitchId, sender: peerId, body: '切替メッセージ' }

    netA.timelines[chA] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 3,
      observed_seq: 3,
      has_more: false,
      items: [
        { kind: 'message', message: mMove },
        { kind: 'message', message: mDelete },
        { kind: 'message', message: mSwitch },
      ],
    })

    let resolvePendingDmOpen: ((r: api.Result<api.Dm>) => void) | null = null
    const rawA = createSession({
      selfId,
      organizationId: orgA,
      onEnded: () => {},
      ...netA.options(selfId),
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => ok({ history_generation: hg, dms: [], next_cursor: null }),
        open: () => new Promise<api.Result<api.Dm>>((resolve) => { resolvePendingDmOpen = resolve }),
      },
    })
    const membersA = createMembers(orgA, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, peerMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersA.load()
    netA.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chA, 'general-a')] }))
    netA.socket.onReady()
    rawA.dms.ready()
    await settle()
    netA.subscribed(chA, 3)
    await settle()

    // Prepare Org B
    const netB = fakeNetwork()
    const mB: api.Message = { ...record(1, chB), id: '00000000-0000-4000-8000-000000000911', sender: peerId, body: '組織Bの投稿' }
    netB.timelines[chB] = ok({
      authors: { identities: [{ id: peerId, name: '組織Bの相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: mB }],
    })
    const rawB = createSession({
      selfId,
      organizationId: orgB,
      onEnded: () => {},
      ...netB.options(selfId),
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => ok({ history_generation: hg, dms: [], next_cursor: null }),
        open: async () => ok(dm('dm-b')),
      },
    })
    const membersB = createMembers(orgB, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, { id: peerId, name: '組織Bの相手', role: 'member' }] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '組織Bの相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersB.load()
    netB.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chB, 'general-b')] }))
    netB.socket.onReady()
    rawB.dms.ready()
    await settle()
    netB.subscribed(chB, 1)
    await settle()

    const wsA = makeWorkspaceSession(rawA, orgA)
    const wsB = makeWorkspaceSession(rawB, orgB)
    const nav = createNavigation(makeBrowser(`/o/${orgA}/c/${chA}`))
    const state = $state({
      session: wsA,
      members: membersAdapter(membersA),
      organization: makeOrgIdentity(orgA, '組織A', selfMember),
      selectedOrganizationId: orgA,
    })

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const observedSelectedA: Array<string | null> = []
    const observedSelectedB: Array<string | null> = []
    const stopObsA = rawA.channels.subscribe(() => observedSelectedA.push(rawA.channels.get().selectedId))
    const stopObsB = rawB.channels.subscribe(() => observedSelectedB.push(rawB.channels.get().selectedId))
    const selectHintSpyA = vi.spyOn(rawA.channels, 'selectHint')
    const selectHintSpyB = vi.spyOn(rawB.channels, 'selectHint')
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        get session() { return state.session },
        navigation: nav,
        get members() { return state.members },
        get organization() { return state.organization },
        get selectedOrganizationId() { return state.selectedOrganizationId },
      },
    })
    try {
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')
      const clickDm = () =>
        queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()

      // 1. Late immediate DM success after Move must never select any Channel or navigate
      host.querySelector(`[data-message-id="${mMoveId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      clickDm()
      await settle()
      const resolveMoveSuccess = resolvePendingDmOpen!
      resolvePendingDmOpen = null

      netA.timelines[chA] = ok({
        authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
        history_generation: hg,
        as_of_seq: 4,
        observed_seq: 4,
        has_more: false,
        items: [
          { kind: 'message', message: mDelete },
          { kind: 'message', message: mSwitch },
        ],
      })
      netA.socket.onEvent({
        type: 'message',
        kind: 'move',
        seq: 4,
        version: 4,
        channel_id: chA,
        root_id: mMoveId,
        history_generation: hg,
        source_topic_id: null,
        destination_topic_id: destTopic1,
        operation_id: 'move-4',
      })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      observedSelectedA.length = 0
      selectHintSpyA.mockClear()
      resolveMoveSuccess(ok(dm('dm-late-move', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })))
      await settle()
      flushSync()
      expect(selectHintSpyA).not.toHaveBeenCalled()
      expect(observedSelectedA).not.toContain('dm-late-move')
      expect(nav.get().target?.organizationId).toBe(orgA)
      expect(nav.get().target?.channelId).toBe(chA)
      expect(rawA.channels.get().selectedId).toBe(chA)

      // 2. Late immediate DM success after Delete must never select any Channel or navigate
      host.querySelector(`[data-message-id="${mDeleteId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      clickDm()
      await settle()
      const resolveDeleteSuccess = resolvePendingDmOpen!
      resolvePendingDmOpen = null

      netA.socket.onEvent({
        type: 'message',
        kind: 'delete',
        seq: 5,
        message: {
          ...mDelete,
          body: undefined,
          deleted: true,
          version: 5,
        },
      })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      observedSelectedA.length = 0
      selectHintSpyA.mockClear()
      resolveDeleteSuccess(ok(dm('dm-late-delete', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })))
      await settle()
      flushSync()
      expect(selectHintSpyA).not.toHaveBeenCalled()
      expect(observedSelectedA).not.toContain('dm-late-delete')
      expect(nav.get().target?.organizationId).toBe(orgA)
      expect(nav.get().target?.channelId).toBe(chA)
      expect(rawA.channels.get().selectedId).toBe(chA)

      // 3. Late immediate DM success after Organization switch must never select any Channel or navigate
      host.querySelector(`[data-message-id="${mSwitchId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      clickDm()
      await settle()
      const resolveOrgSwitchSuccess = resolvePendingDmOpen!
      resolvePendingDmOpen = null

      state.session = wsB
      state.members = membersAdapter(membersB)
      state.organization = makeOrgIdentity(orgB, '組織B', selfMember)
      state.selectedOrganizationId = orgB
      nav.openUrl({ organizationId: orgB, channelId: chB, topicId: null, panel: null })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      observedSelectedA.length = 0
      observedSelectedB.length = 0
      selectHintSpyA.mockClear()
      selectHintSpyB.mockClear()
      resolveOrgSwitchSuccess(ok(dm('dm-late-org', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })))
      await settle()
      flushSync()
      expect(selectHintSpyA).not.toHaveBeenCalled()
      expect(selectHintSpyB).not.toHaveBeenCalled()
      expect(observedSelectedA).not.toContain('dm-late-org')
      expect(observedSelectedB).not.toContain('dm-late-org')
      expect(nav.get().target?.organizationId).toBe(orgB)
      expect(nav.get().target?.channelId).toBe(chB)
      expect(rawA.channels.get().selectedId).toBe(chA)
      expect(rawB.channels.get().selectedId).toBe(chB)
    } finally {
      stopObsA()
      stopObsB()
      await unmount(instance)
      rawA.close()
      rawB.close()
      membersA.close()
      membersB.close()
    }
  })

  it('fences late recovered DM navigation after Move without selecting any Channel', async () => {
    vi.useFakeTimers()
    const orgId = 'org-rec'
    const chId = 'ch-rec'
    const selfId = '00000000-0000-4000-8000-000000000061'
    const peerId = '00000000-0000-4000-8000-000000000062'
    const mRecoverId = '00000000-0000-4000-8000-000000000861'
    const destTopic = '00000000-0000-4000-8000-000000000899'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const peerMember: api.Member = { id: peerId, name: '相手', role: 'member' }
    const mRecover: api.Message = { ...record(1, chId), id: mRecoverId, sender: peerId, body: '復旧対象メッセージ' }

    const net = fakeNetwork()
    net.timelines[chId] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: mRecover }],
    })

    let resolvePendingDmOpen: ((r: api.Result<api.Dm>) => void) | null = null
    let dmListResponse: api.Result<api.DmList> = ok({ history_generation: hg, dms: [], next_cursor: null })
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...net.options(selfId),
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => dmListResponse,
        open: () => new Promise<api.Result<api.Dm>>((resolve) => { resolvePendingDmOpen = resolve }),
      },
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, peerMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'general')] }))
    net.socket.onReady()
    raw.dms.ready()
    await vi.advanceTimersByTimeAsync(1000)
    await settle()
    net.subscribed(chId, 1)
    await settle()

    const nav = createNavigation(makeBrowser(`/o/${orgId}/c/${chId}`))
    const wsSession = makeWorkspaceSession(raw, orgId)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: wsSession,
        navigation: nav,
        members: membersAdapter(membersCtrl),
        organization: makeOrgIdentity(orgId, '組織Rec', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')
      host.querySelector(`[data-message-id="${mRecoverId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()
      const resolveRecoverError = resolvePendingDmOpen!
      resolvePendingDmOpen = null

      resolveRecoverError({ ok: false, kind: 'http', status: 500, error: 'internal' })
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)
      expect(raw.dms.get().recoveryPeer).toBe(peerId)
      expect(nav.get().target?.channelId).toBe(chId)

      net.timelines[chId] = ok({
        authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
        history_generation: hg,
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        items: [],
      })
      net.socket.onEvent({
        type: 'message',
        kind: 'move',
        seq: 2,
        version: 2,
        channel_id: chId,
        root_id: mRecoverId,
        history_generation: hg,
        source_topic_id: null,
        destination_topic_id: destTopic,
        operation_id: 'move-2',
      })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      const observedSelected: Array<string | null> = []
      const stopObs = raw.channels.subscribe(() => observedSelected.push(raw.channels.get().selectedId))
      const selectHintSpy = vi.spyOn(raw.channels, 'selectHint')
      try {
        dmListResponse = ok({
          history_generation: hg,
          dms: [dm('dm-recovered', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })],
          next_cursor: null,
        })
        await vi.advanceTimersByTimeAsync(2000)
        await settle()
        flushSync()
        expect(raw.dms.get().recovered).toBe('dm-recovered')
        expect(selectHintSpy).not.toHaveBeenCalled()
        expect(observedSelected).not.toContain('dm-recovered')
        expect(nav.get().target?.organizationId).toBe(orgId)
        expect(nav.get().target?.channelId).toBe(chId)
        expect(raw.channels.get().selectedId).toBe(chId)
      } finally {
        stopObs()
      }
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
      vi.useRealTimers()
    }
  })

  it('reactively hides メンションする when Reply Composer becomes disabled while the popover is open', async () => {
    const orgId = 'org-r'
    const chId = 'ch-r'
    const selfId = '00000000-0000-4000-8000-000000000051'
    const bobId = '00000000-0000-4000-8000-000000000052'
    const mRootId = '00000000-0000-4000-8000-000000000851'
    const mReplyId = '00000000-0000-4000-8000-000000000852'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: '自分', role: 'owner' }
    const bobMember: api.Member = { id: bobId, name: 'ボブ', role: 'member' }

    const net = fakeNetwork()
    const mRoot: api.Message = { ...record(1, chId), id: mRootId, sender: bobId, body: '親メッセージ' }
    const mReply: api.Message = {
      ...record(2, chId),
      id: mReplyId,
      sender: bobId,
      reply_to: mRootId,
      reply_root_id: mRootId,
      body: '返信メッセージ',
    }
    net.timelines[chId] = ok({
      authors: { identities: [{ id: bobId, name: 'ボブ', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      items: [{ kind: 'message', message: mRoot }],
    })

    let replyChainCalls = 0
    const netOpts = net.options(selfId)
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...netOpts,
      repliesApi: {
        listReplyChain: async () => {
          replyChainCalls += 1
          if (replyChainCalls === 1) {
            return ok(replyPage({
              history_generation: hg,
              as_of_seq: 2,
              observed_seq: 2,
              root_id: mRootId,
              messages: [mRoot, mReply],
              has_more: true,
            }))
          }
          return { ok: false, kind: 'http', status: 404, error: 'reply_chain_not_found' }
        },
      },
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => ok({ history_generation: hg, dms: [], next_cursor: null }),
        open: async () => ok(dm('dm-r')),
      },
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, bobMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: bobId, name: 'ボブ', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'general')] }))
    net.socket.onReady()
    await settle()
    net.subscribed(chId, 2)
    await settle()

    const nav = createNavigation(makeBrowser(`/o/${orgId}/c/${chId}?panel=reply:${mRootId}`))
    const wsSession = makeWorkspaceSession(raw, orgId)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: wsSession,
        navigation: nav,
        members: membersAdapter(membersCtrl),
        organization: makeOrgIdentity(orgId, '組織R', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      const replySenderBtn = queryAll(host, '#panel-content button.ui-message-row__sender').find(b => b.textContent === 'ボブ')!
      replySenderBtn.click()
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')
      const popoverButtons = () => queryAll(popover()!, 'button').map(b => b.textContent?.trim())
      expect(popover()?.open).toBe(true)
      expect(popoverButtons()).toContain('メンションする')

      // Reply-only target becomes unavailable -> Reply Composer disables while Workspace/main inputs stay stable
      await raw.navigationTargets.load(
        { organizationId: orgId, channelId: chId, topicId: null, panel: `reply:${mRootId}` },
        true,
      )
      await settle()
      flushSync()

      expect(raw.sync.get().channels[chId]?.state).toBe('ready')
      expect(host.querySelector('#main-content textarea')?.disabled).toBe(false)
      expect(popover()?.open).toBe(true)
      expect(host.querySelector('#panel-content textarea')?.disabled).toBe(true)
      expect(popoverButtons()).not.toContain('メンションする')
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
    }
  })

  it('invalidates popover DM origin when closed after canSelect passes before immediate or recovery navigation runs', async () => {
    vi.useFakeTimers()
    const orgId = 'org-post-canselect'
    const chId = 'ch-post-canselect'
    const selfId = '00000000-0000-4000-8000-000000000061'
    const peerId = '00000000-0000-4000-8000-000000000062'
    const mImmId = '00000000-0000-4000-8000-000000000861'
    const mRecId = '00000000-0000-4000-8000-000000000862'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const peerMember: api.Member = { id: peerId, name: '相手', role: 'member' }
    const mImm: api.Message = { ...record(1, chId), id: mImmId, sender: peerId, body: '即時競合メッセージ' }
    const mRec: api.Message = { ...record(2, chId), id: mRecId, sender: peerId, body: '回復競合メッセージ' }

    const net = fakeNetwork()
    net.timelines[chId] = ok({
      authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 2,
      observed_seq: 2,
      has_more: false,
      items: [
        { kind: 'message', message: mImm, reply_count: 0 },
        { kind: 'message', message: mRec, reply_count: 0 },
      ],
    })

    let resolvePendingDmOpen: ((r: api.Result<api.Dm>) => void) | null = null
    let dmListResponse: api.Result<api.DmList> = ok({ history_generation: hg, dms: [], next_cursor: null })
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...net.options(selfId),
      dmsApi: {
        list: async () => dmListResponse,
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        open: () => new Promise<api.Result<api.Dm>>(resolve => { resolvePendingDmOpen = resolve }),
      },
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, peerMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'general')] }))
    net.socket.onReady()
    raw.dms.ready()
    await settle()
    net.subscribed(chId, 2)
    await settle()

    const nav = createNavigation(makeBrowser(`/o/${orgId}/c/${chId}`))
    const wsSession = makeWorkspaceSession(raw, orgId)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: wsSession,
        navigation: nav,
        members: membersAdapter(membersCtrl),
        organization: makeOrgIdentity(orgId, '組織PostCanSelect', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')

      // 1) Immediate path: canSelect passes (origin.allowed = true), then the popover closes
      // before handleProfileOpenDm's navigation callback executes.
      host.querySelector(`[data-message-id="${mImmId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)

      let closedAfterImmediateCanSelect = false
      const stopImm = raw.dms.subscribe(() => {
        const state = raw.dms.get()
        if (!closedAfterImmediateCanSelect && !state.busy && state.selected === 'dm-imm-race') {
          closedAfterImmediateCanSelect = true
          // Close the popover via its close button after canSelect passed but before workspace.openDm's callback runs.
          queryAll(popover()!, 'button').find(b => b.getAttribute('aria-label')?.includes('閉じる'))!.click()
        }
      })
      try {
        queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
        await settle()
        resolvePendingDmOpen!(ok(dm('dm-imm-race', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })))
        await settle()
        flushSync()
      } finally {
        stopImm()
      }

      expect(closedAfterImmediateCanSelect).toBe(true)
      expect(popover()).toBeNull()
      expect(nav.get().target?.channelId).toBe(chId)

      // Restore channel selection to chId for the recovery subcase.
      raw.channels.select(chId)
      await settle()
      flushSync()

      // 2) Recovery path: canSelect passes (origin.allowed = true), then the popover closes
      // before the recovery $effect runs.
      host.querySelector(`[data-message-id="${mRecId}"] button.ui-message-row__sender`)!.click()
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)

      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()
      resolvePendingDmOpen!({ ok: false, kind: 'http', status: 500, error: 'internal' })
      await settle()
      flushSync()
      expect(raw.dms.get().recoveryPeer).toBe(peerId)
      expect(popover()?.open).toBe(true)

      let closedAfterRecoveryCanSelect = false
      const stopRec = raw.dms.subscribe(() => {
        const state = raw.dms.get()
        if (!closedAfterRecoveryCanSelect && state.recovered === 'dm-rec-race') {
          closedAfterRecoveryCanSelect = true
          // Close the popover synchronously right after recovered/canSelect ran, before Svelte flushes the recovery $effect.
          queryAll(popover()!, 'button').find(b => b.getAttribute('aria-label')?.includes('閉じる'))!.click()
        }
      })
      try {
        dmListResponse = ok({
          history_generation: hg,
          dms: [dm('dm-rec-race', { history_generation: hg, peer: { id: peerId, name: '相手', active: true } })],
          next_cursor: null,
        })
        await vi.advanceTimersByTimeAsync(2000)
        await settle()
        flushSync()
      } finally {
        stopRec()
      }

      expect(closedAfterRecoveryCanSelect).toBe(true)
      expect(popover()).toBeNull()
      expect(nav.get().target?.channelId).toBe(chId)
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
      vi.useRealTimers()
    }
  })
})
