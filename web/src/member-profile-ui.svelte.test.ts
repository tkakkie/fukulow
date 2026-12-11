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
import { installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import { replyPage } from './topic-test-helpers'
import MessageRow from './ui/MessageRow.svelte'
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

function makeWorkspaceSession(
  raw: ReturnType<typeof createSession>,
  organizationId: string,
  extra?: { dms?: ReturnType<typeof dmsAdapter> },
) {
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
    dms: extra?.dms ?? dmsAdapter(raw.dms),
    close: () => raw.close(),
  }
}

describe('Member profile popover UI and regressions (#1554)', () => {
  it('MessageRow sender name and accepted Mentions follow row-link tabindex rules and omit triggers on pending/deleted rows', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onopenprofile = vi.fn()
    const mentionedId = '00000000-0000-4000-8000-000000000011'
    const rejectedId = '00000000-0000-4000-8000-000000000012'
    const state = $state({
      rovingTabindex: 0 as 0 | -1,
      pendingStatus: undefined as 'sending' | 'throttled' | 'failed' | undefined,
      deletedPlaceholder: false,
    })

    const instance = mount(MessageRow, {
      target: host as unknown as Element,
      props: {
        senderId: '00000000-0000-4000-8000-000000000010',
        senderName: 'アリス',
        body: `こんにちは @{member:${mentionedId}} @{member:${rejectedId}}`,
        bodyId: 'm1',
        mentions: [{ member_id: mentionedId, name: 'ボブ' }],
        focusable: true,
        get rovingTabindex() { return state.rovingTabindex },
        get pendingStatus() { return state.pendingStatus },
        get deletedPlaceholder() { return state.deletedPlaceholder },
        onopenprofile,
      },
    })
    try {
      flushSync()
      const senderBtn = host.querySelector('button.ui-message-row__sender')!
      const mentionBtns = queryAll(host, 'button.ui-message-body__mention')
      expect(senderBtn.textContent).toBe('アリス')
      expect(senderBtn.getAttribute('tabindex')).toBe('0')
      expect(senderBtn.getAttribute('aria-haspopup')).toBe('dialog')
      expect(mentionBtns).toHaveLength(1)
      expect(mentionBtns[0].textContent).toBe('@ボブ')
      expect(mentionBtns[0].getAttribute('tabindex')).toBe('0')
      expect(mentionBtns[0].getAttribute('aria-haspopup')).toBe('dialog')

      senderBtn.click()
      expect(onopenprofile).toHaveBeenCalledWith('00000000-0000-4000-8000-000000000010', 'アリス', senderBtn)
      mentionBtns[0].click()
      expect(onopenprofile).toHaveBeenCalledWith(mentionedId, 'ボブ', mentionBtns[0])

      // Inactive row keeps sender and mention buttons out of Tab order
      state.rovingTabindex = -1
      flushSync()
      expect(host.querySelector('button.ui-message-row__sender')?.getAttribute('tabindex')).toBe('-1')
      expect(host.querySelector('button.ui-message-body__mention')?.getAttribute('tabindex')).toBe('-1')

      // Pending and deleted rows do not render interactive profile triggers
      state.rovingTabindex = 0
      state.pendingStatus = 'sending'
      flushSync()
      expect(host.querySelector('button.ui-message-row__sender')).toBeNull()
      expect(host.querySelector('button.ui-message-body__mention')).toBeNull()

      state.pendingStatus = undefined
      state.deletedPlaceholder = true
      flushSync()
      expect(host.querySelector('button.ui-message-row__sender')).toBeNull()
      expect(host.querySelector('button.ui-message-body__mention')).toBeNull()
    } finally {
      await unmount(instance)
    }
  })

  it('opens non-modal popover across Timeline, TopicView, and ReplyPanel, returns focus on Esc, inserts Mention at caret, hides Mention when Composer disabled, and handles DM open/denial', async () => {
    const orgId = 'org-1'
    const chId = 'ch-1'
    const topicId = '00000000-0000-4000-8000-000000000501'
    const selfId = '00000000-0000-4000-8000-000000000001'
    const bobId = '00000000-0000-4000-8000-000000000002'
    const deactivatedId = '00000000-0000-4000-8000-000000000003'
    const mMainId = '00000000-0000-4000-8000-000000000601'
    const mDeactId = '00000000-0000-4000-8000-000000000602'
    const mSelfId = '00000000-0000-4000-8000-000000000603'
    const mTopicId = '00000000-0000-4000-8000-000000000604'
    const mReplyId = '00000000-0000-4000-8000-000000000605'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: '自分', role: 'owner' }
    const bobMember: api.Member = { id: bobId, name: 'ボブ', role: 'admin' }

    const net = fakeNetwork()
    const mMain: api.Message = {
      ...record(1, chId),
      id: mMainId,
      sender: bobId,
      body: 'メインの投稿',
    }
    const mDeact: api.Message = {
      ...record(2, chId),
      id: mDeactId,
      sender: deactivatedId,
      body: '過去の投稿',
    }
    const mSelf: api.Message = {
      ...record(3, chId),
      id: mSelfId,
      sender: selfId,
      body: `返信します @{member:${bobId}} @{member:${selfId}}`,
      mentions: [
        { member_id: bobId, name: 'ボブ' },
        { member_id: selfId, name: '自分' },
      ],
    }
    const mTopic: api.Message = {
      ...record(4, chId),
      id: mTopicId,
      topic_id: topicId,
      sender: bobId,
      body: `トピック内の投稿 @{member:${bobId}}`,
      mentions: [{ member_id: bobId, name: 'ボブ' }],
    }
    const mReply: api.Message = {
      ...record(5, chId),
      id: mReplyId,
      sender: bobId,
      reply_to: mMainId,
      reply_root_id: mMainId,
      body: `返信 @{member:${deactivatedId}}`,
      mentions: [{ member_id: deactivatedId, name: '退職者' }],
    }

    net.timelines[chId] = ok({
      authors: {
        identities: [
          { id: bobId, name: 'ボブ', deactivated: false },
          { id: deactivatedId, name: '退職者', deactivated: true },
        ],
      },
      history_generation: hg,
      as_of_seq: 5,
      observed_seq: 5,
      has_more: false,
      items: [
        { kind: 'message', message: mMain },
        { kind: 'message', message: mDeact },
        { kind: 'message', message: mSelf },
        {
          kind: 'topic',
          topic: {
            id: topicId,
            name: '設計',
            first_seq: 4,
            last_seq: 4,
            read_seq: 4,
            unread_count: 0,
            mention_unread_count: 0,
            message_count: 1,
            latest_message: mTopic,
          },
        },
      ],
    })
    net.topicSummaries[`${chId}:${topicId}`] = ok({
      history_generation: hg,
      as_of_seq: 5,
      observed_seq: 5,
      topic: {
        id: topicId,
        name: '設計',
        first_seq: 4,
        last_seq: 4,
        read_seq: 4,
        unread_count: 0,
        mention_unread_count: 0,
        message_count: 1,
        latest_message: mTopic,
      },
    })
    net.topicMessages[`${chId}:${topicId}`] = ok({
      history_generation: hg,
      as_of_seq: 5,
      observed_seq: 5,
      messages: [mTopic],
      has_more: false,
    })
    net.replyChains[`${chId}:${mMainId}`] = ok(replyPage({
      history_generation: hg,
      as_of_seq: 5,
      observed_seq: 5,
      root_id: mMainId,
      messages: [mMain, mReply],
      has_more: false,
    }))

    const baseCh = channel(chId, 'general')
    const ch = { ...baseCh, capabilities: { ...baseCh.capabilities, can_archive: { allowed: true } } }
    const archivedCh = { ...ch, archived: true }
    let currentChannelRow = ch
    const netOpts = net.options(selfId)
    let dmOpenResult: api.Result<api.Dm> = { ok: false, kind: 'http', status: 403, error: 'forbidden' }
    const dmOpenSpy = vi.fn(async () => dmOpenResult)
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...netOpts,
      channelsApi: {
        ...netOpts.channelsApi!,
        listChannels: async () => ok({ history_generation: hg, channels: currentChannelRow.archived ? [] : [currentChannelRow] }),
        getChannel: async () => ok(currentChannelRow),
        updateChannel: async () => {
          currentChannelRow = archivedCh
          return ok(undefined)
        },
      },
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => ok({ history_generation: hg, dms: [], next_cursor: null }),
        open: dmOpenSpy,
      },
    })
    const lookupSpy = vi.fn(async () => ok({
      identities: [
        { id: bobId, name: 'ボブ', deactivated: false },
        { id: deactivatedId, name: '退職者', deactivated: true },
      ],
    }))
    const listMembersSpy = vi.fn(async () => ok({ members: [selfMember, bobMember] }))
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: listMembersSpy,
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: lookupSpy,
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()
    membersCtrl.authors.seed([{ id: deactivatedId, name: '退職者', deactivated: true }])

    net.socket.onReady()
    raw.dms.ready()
    await settle()
    net.subscribed(chId, 5)
    await settle()

    const navigation = createNavigation(makeBrowser(`/o/${orgId}/c/${chId}`))
    const wsSession = makeWorkspaceSession(raw, orgId)
    const members = membersAdapter(membersCtrl)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: wsSession,
        navigation,
        members,
        organization: makeOrgIdentity(orgId, '組織1', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      const lookupCallsBefore = lookupSpy.mock.calls.length
      const listCallsBefore = listMembersSpy.mock.calls.length

      // 1. Main Timeline: activate Bob's sender name -> non-modal popover with Role, DM, Mention
      const bobSenderBtn = queryAll(host, '#main-content button.ui-message-row__sender').find(b => b.textContent === 'ボブ')!
      bobSenderBtn.focus()
      bobSenderBtn.click()
      await settle()
      flushSync()

      const popover = () => host.querySelector('dialog.ui-profile-popover')
      expect(popover()?.open).toBe(true)
      expect(popover()?.isModal).toBe(false)
      expect(popover()?.getAttribute('aria-modal')).toBeNull()
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('ボブ')
      expect(popover()?.querySelector('.ui-profile-popover__role')?.textContent).toBe('管理者')
      const popoverButtons = () => queryAll(popover()!, 'button').map(b => b.textContent?.trim())
      expect(popoverButtons()).toContain('ダイレクトメッセージを開く')
      expect(popoverButtons()).toContain('メンションする')
      // No new fetch by id when opening popover
      expect(lookupSpy.mock.calls.length).toBe(lookupCallsBefore)
      expect(listMembersSpy.mock.calls.length).toBe(listCallsBefore)

      // 2. DM open denial (403) maps to existing DM error copy inside popover
      const dmBtn = queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!
      dmBtn.click()
      await settle()
      flushSync()
      expect(dmOpenSpy).toHaveBeenCalledTimes(1)
      expect(raw.dms.get().message).toBe('ダイレクトメッセージを開く権限がありません。')
      expect(popover()?.textContent).toContain('ダイレクトメッセージを開く権限がありません。')

      // DM open denial (member_not_found) maps to existing DM error copy
      dmOpenResult = { ok: false, kind: 'http', status: 404, error: 'member_not_found' }
      dmBtn.click()
      await settle()
      flushSync()
      expect(popover()?.textContent).toContain('このメンバーとのダイレクトメッセージは開けません。')

      // 3. Esc closes popover and returns focus to invoker (bobSenderBtn)
      const escEvent = new MiniDomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      popover()!.dispatchEvent(escEvent)
      await settle()
      flushSync()
      expect(popover()).toBeNull()
      expect(dom.doc.activeElement).toBe(bobSenderBtn)

      // 4. Deactivated Member shows （無効） and NO DM button
      const deactSenderBtn = queryAll(host, '#main-content button.ui-message-row__sender').find(b => b.textContent === '退職者（無効）')!
      deactSenderBtn.click()
      await settle()
      flushSync()
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('退職者（無効）')
      expect(popover()?.querySelector('.ui-profile-popover__role')).toBeNull()
      expect(popoverButtons()).not.toContain('ダイレクトメッセージを開く')
      expect(popoverButtons()).toContain('メンションする')

      // 5. Self (opened via rendered Mention @自分) shows NO DM button
      const selfMentionBtn = queryAll(host, '#main-content button.ui-message-body__mention').find(b => b.textContent === '@自分')!
      selfMentionBtn.click()
      await settle()
      flushSync()
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('自分')
      expect(popover()?.querySelector('.ui-profile-popover__role')?.textContent).toBe('オーナー')
      expect(popoverButtons()).not.toContain('ダイレクトメッセージを開く')
      expect(popoverButtons()).toContain('メンションする')

      // 6. メンションする inserts @{member:<id>} at caret of main Composer without replacing existing draft
      const mainTextarea = host.querySelector('#main-content textarea')!
      mainTextarea.value = '先頭 末尾'
      mainTextarea.selectionStart = 3
      mainTextarea.selectionEnd = 3
      mainTextarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
      flushSync()

      const bobMentionBtn = queryAll(host, '#main-content button.ui-message-body__mention').find(b => b.textContent === '@ボブ')!
      bobMentionBtn.click()
      await settle()
      flushSync()
      const mentionActionBtn = queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'メンションする')!
      mentionActionBtn.click()
      await settle()
      flushSync()
      expect(popover()).toBeNull()
      expect(mainTextarea.value).toBe(`先頭 @{member:${bobId}} 末尾`)
      expect(dom.doc.activeElement).toBe(mainTextarea)

      // 7. ReplyPanel: opens from rendered Mention, inserts into reply Composer draft, and Esc does NOT close ReplyPanel
      const replyBtn = queryAll(host, '#main-content footer button').find(b => b.textContent?.trim() === '返信')!
      replyBtn.click()
      await settle()
      flushSync()

      const replyDeactMention = queryAll(host, '#panel-content button.ui-message-body__mention').find(b => b.textContent === '@退職者')!
      replyDeactMention.click()
      await settle()
      flushSync()
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('退職者（無効）')
      expect(popoverButtons()).not.toContain('ダイレクトメッセージを開く')

      // Esc closes popover only, ReplyPanel stays open, focus returns to replyDeactMention
      const replyEsc = new MiniDomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      popover()!.dispatchEvent(replyEsc)
      await settle()
      flushSync()
      expect(popover()).toBeNull()
      expect(host.querySelector('#panel-content')).not.toBeNull()
      expect(dom.doc.activeElement).toBe(replyDeactMention)

      // Open from ReplyPanel sender name and insert Mention into reply Composer (not main Composer)
      const replySenderBtn = queryAll(host, '#panel-content button.ui-message-row__sender').find(b => b.textContent === 'ボブ')!
      replySenderBtn.click()
      await settle()
      flushSync()
      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'メンションする')!.click()
      await settle()
      flushSync()
      const replyTextarea = host.querySelector('#panel-content textarea')!
      expect(replyTextarea.value).toBe(`@{member:${bobId}} `)

      // 8. TopicView: open TopicView, keyboard-activate rendered Mention and return focus on Esc, then insert Mention into Topic Composer
      navigation.navigate({ type: 'close' })
      navigation.navigate({ type: 'topic', topicId, phone: false })
      await settle()
      flushSync()

      const topicMentionBtn = queryAll(host, '#main-content button.ui-message-body__mention').find(b => b.textContent === '@ボブ')!
      expect(topicMentionBtn.getAttribute('tabindex')).toBe('0')
      expect(topicMentionBtn.getAttribute('aria-haspopup')).toBe('dialog')
      topicMentionBtn.focus()
      const enterOnMention = new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      topicMentionBtn.dispatchEvent(enterOnMention)
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('ボブ')
      // Row Enter shortcut must not open ReplyPanel when activating the Mention button
      expect(host.querySelector('#panel-content')).toBeNull()

      const topicMentionEsc = new MiniDomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      popover()!.dispatchEvent(topicMentionEsc)
      await settle()
      flushSync()
      expect(popover()).toBeNull()
      expect(dom.doc.activeElement).toBe(topicMentionBtn)

      const topicSenderBtn = queryAll(host, '#main-content button.ui-message-row__sender').find(b => b.textContent === 'ボブ')!
      topicSenderBtn.click()
      await settle()
      flushSync()
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('ボブ')
      expect(popoverButtons()).toContain('メンションする')
      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'メンションする')!.click()
      await settle()
      flushSync()
      const topicTextarea = host.querySelector('#main-content textarea')!
      expect(topicTextarea.value).toBe(`@{member:${bobId}} `)

      // 9. Disabled Composer (archived Channel) hides メンションする
      await raw.channels.archive(chId)
      await raw.channels.load()
      await settle()
      flushSync()

      const archivedTopicSender = queryAll(host, '#main-content button.ui-message-row__sender').find(b => b.textContent === 'ボブ')!
      archivedTopicSender.click()
      await settle()
      flushSync()
      expect(popoverButtons()).not.toContain('メンションする')
      expect(popoverButtons()).toContain('ダイレクトメッセージを開く')
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
    }
  })

  it('Guest without a shared grant sees no Role and no DM button; Guest with a shared grant sees Role and still no DM button', async () => {
    const orgId = 'org-g'
    const chId = 'ch-g'
    const guestId = '00000000-0000-4000-8000-000000000021'
    const sharedId = '00000000-0000-4000-8000-000000000022'
    const unsharedId = '00000000-0000-4000-8000-000000000023'
    const hg = record(1, chId).history_generation

    const guestMember: api.Member = { id: guestId, name: 'ゲスト', role: 'guest' }
    const sharedMember: api.Member = { id: sharedId, name: '共有メンバー', role: 'member' }

    const net = fakeNetwork()
    const m1: api.Message = {
      ...record(1, chId),
      id: '00000000-0000-4000-8000-000000000701',
      sender: unsharedId,
      body: `連絡 @{member:${sharedId}}`,
      mentions: [{ member_id: sharedId, name: '共有メンバー' }],
    }
    net.timelines[chId] = ok({
      authors: { identities: [{ id: unsharedId, name: '非共有メンバー', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: m1 }],
    })

    const raw = createSession({
      selfId: guestId,
      organizationId: orgId,
      onEnded: () => {},
      ...net.options(guestId),
      dmsApi: {
        changes: async () => ok({ dms: [], next_cursor: 'c', caught_up: true }),
        list: async () => ok({ history_generation: hg, dms: [], next_cursor: null }),
        open: async () => ({ ok: false, kind: 'http', status: 403, error: 'forbidden' }),
      },
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [guestMember, sharedMember] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: unsharedId, name: '非共有メンバー', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'guest')
    await membersCtrl.load()
    membersCtrl.authors.seed([{ id: unsharedId, name: '非共有メンバー', deactivated: false }])

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'shared')] }))
    net.socket.onReady()
    await settle()
    net.subscribed(chId, 1)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Workspace, {
      target: host as unknown as Element,
      props: {
        session: makeWorkspaceSession(raw, orgId),
        navigation: createNavigation(makeBrowser(`/o/${orgId}/c/${chId}`)),
        members: membersAdapter(membersCtrl),
        organization: makeOrgIdentity(orgId, '組織G', guestMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      // Non-shared Member: name only, no Role, no DM button
      const unsharedBtn = queryAll(host, '#main-content button.ui-message-row__sender').find(b => b.textContent === '非共有メンバー')!
      unsharedBtn.click()
      await settle()
      flushSync()
      let pop = host.querySelector('dialog.ui-profile-popover')!
      expect(pop.querySelector('.ui-profile-popover__name')?.textContent).toBe('非共有メンバー')
      expect(pop.querySelector('.ui-profile-popover__role')).toBeNull()
      expect(queryAll(pop, 'button').map(b => b.textContent?.trim())).not.toContain('ダイレクトメッセージを開く')

      // Shared Member (in Guest's directory): sees Role, still no DM button
      const sharedMention = queryAll(host, '#main-content button.ui-message-body__mention').find(b => b.textContent === '@共有メンバー')!
      sharedMention.click()
      await settle()
      flushSync()
      pop = host.querySelector('dialog.ui-profile-popover')!
      expect(pop.querySelector('.ui-profile-popover__name')?.textContent).toBe('共有メンバー')
      expect(pop.querySelector('.ui-profile-popover__role')?.textContent).toBe('メンバー')
      expect(queryAll(pop, 'button').map(b => b.textContent?.trim())).not.toContain('ダイレクトメッセージを開く')
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
    }
  })

  it('regressions: closes popover and fences late DM responses across Move, Delete, and Organization switch', async () => {
    const orgA = 'org-a'
    const orgB = 'org-b'
    const chA = 'ch-a'
    const chB = 'ch-b'
    const selfId = '00000000-0000-4000-8000-000000000031'
    const peerId = '00000000-0000-4000-8000-000000000032'
    const mMoveId = '00000000-0000-4000-8000-000000000801'
    const mDeleteId = '00000000-0000-4000-8000-000000000802'
    const mSwitchId = '00000000-0000-4000-8000-000000000803'
    const destTopicId = '00000000-0000-4000-8000-000000000899'
    const hg = record(1, chA).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const peerMember: api.Member = { id: peerId, name: '相手', role: 'member' }

    const netA = fakeNetwork()
    const mMove: api.Message = { ...record(1, chA), id: mMoveId, sender: peerId, body: '移動するメッセージ' }
    const mDelete: api.Message = { ...record(2, chA), id: mDeleteId, sender: peerId, body: '削除するメッセージ' }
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
    await settle()
    netA.subscribed(chA, 3)
    await settle()

    // Prepare Org B
    const netB = fakeNetwork()
    const mB: api.Message = { ...record(1, chB), id: '00000000-0000-4000-8000-000000000901', sender: peerId, body: '組織Bの投稿' }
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
      listMembers: async () => ok({ members: [selfMember, { id: peerId, name: '組織Bの相手', role: 'guest' }] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async () => ok({ identities: [{ id: peerId, name: '組織Bの相手', deactivated: false }] }),
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersB.load()
    netB.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chB, 'general-b')] }))
    netB.socket.onReady()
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

      // --- Regression 1: Move closes popover and fences late DM error ---
      const moveRow = host.querySelector(`[data-message-id="${mMoveId}"]`)!
      moveRow.querySelector('button.ui-message-row__sender')!.click()
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)

      // Start DM open (pending)
      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()
      const resolveAfterMove = resolvePendingDmOpen!
      resolvePendingDmOpen = null

      // Deliver Move event moving mMove into destTopicId
      const movedMessage: api.Message = { ...mMove, topic_id: destTopicId }
      netA.timelines[chA] = ok({
        authors: { identities: [{ id: peerId, name: '相手', deactivated: false }] },
        history_generation: hg,
        as_of_seq: 4,
        observed_seq: 4,
        has_more: false,
        items: [
          { kind: 'message', message: mDelete },
          { kind: 'message', message: mSwitch },
          {
            kind: 'topic',
            topic: {
              id: destTopicId,
              name: '移動先',
              first_seq: 4,
              last_seq: 4,
              read_seq: 4,
              unread_count: 0,
              mention_unread_count: 0,
              message_count: 1,
              latest_message: movedMessage,
            },
          },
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
        destination_topic_id: destTopicId,
        operation_id: 'move-4',
      })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      // Late DM refusal arrives after Move: popover stays closed, no stale error leaks
      resolveAfterMove({ ok: false, kind: 'http', status: 403, error: 'forbidden' })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      // --- Regression 2: Delete closes popover and fences late DM error ---
      const deleteRow = host.querySelector(`[data-message-id="${mDeleteId}"]`)!
      deleteRow.querySelector('button.ui-message-row__sender')!.click()
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)

      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()
      const resolveAfterDelete = resolvePendingDmOpen!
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

      resolveAfterDelete({ ok: false, kind: 'http', status: 404, error: 'member_not_found' })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      // --- Regression 3: Organization switch closes popover and fences late DM response ---
      const switchRow = host.querySelector(`[data-message-id="${mSwitchId}"]`)!
      switchRow.querySelector('button.ui-message-row__sender')!.click()
      await settle()
      flushSync()
      expect(popover()?.open).toBe(true)

      queryAll(popover()!, 'button').find(b => b.textContent?.trim() === 'ダイレクトメッセージを開く')!.click()
      await settle()
      const resolveAfterOrgSwitch = resolvePendingDmOpen!
      resolvePendingDmOpen = null

      // Switch to Org B
      rawA.close()
      state.session = wsB
      state.members = membersAdapter(membersB)
      state.organization = makeOrgIdentity(orgB, '組織B', selfMember)
      state.selectedOrganizationId = orgB
      nav.openUrl({ organizationId: orgB, channelId: chB, topicId: null, panel: null })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      // Late DM refusal from Org A settles after Org B is active
      resolveAfterOrgSwitch({ ok: false, kind: 'http', status: 403, error: 'forbidden' })
      await settle()
      flushSync()
      expect(popover()).toBeNull()

      // Opening popover in Org B shows Org B's data with no stale error from Org A
      const orgBSender = host.querySelector('#main-content button.ui-message-row__sender')!
      orgBSender.click()
      await settle()
      flushSync()
      expect(popover()?.querySelector('.ui-profile-popover__name')?.textContent).toBe('組織Bの相手')
      expect(popover()?.querySelector('.ui-profile-popover__role')?.textContent).toBe('ゲスト')
      expect(popover()?.textContent).not.toContain('ダイレクトメッセージを開く権限がありません。')
    } finally {
      await unmount(instance)
      rawA.close()
      rawB.close()
      membersA.close()
      membersB.close()
    }
  })

  it('resolves a deactivated Mention target who is not a visible sender via existing author lookup and shows 名前（無効） in the popover', async () => {
    const orgId = 'org-deact-mention'
    const chId = 'ch-deact-mention'
    const selfId = '00000000-0000-4000-8000-000000000071'
    const senderId = '00000000-0000-4000-8000-000000000072'
    const deactivatedMentionId = '00000000-0000-4000-8000-000000000073'
    const msgId = '00000000-0000-4000-8000-000000000771'
    const hg = record(1, chId).history_generation

    const selfMember: api.Member = { id: selfId, name: 'オーナー', role: 'owner' }
    const activeSender: api.Member = { id: senderId, name: '現役メンバー', role: 'member' }
    const msg: api.Message = {
      ...record(1, chId),
      id: msgId,
      sender: senderId,
      body: `確認 @{member:${deactivatedMentionId}} さん`,
      mentions: [{ member_id: deactivatedMentionId, name: '退職メンバー' }],
    }

    const net = fakeNetwork()
    net.timelines[chId] = ok({
      authors: { identities: [{ id: senderId, name: '現役メンバー', deactivated: false }] },
      history_generation: hg,
      as_of_seq: 1,
      observed_seq: 1,
      has_more: false,
      items: [{ kind: 'message', message: msg, reply_count: 0 }],
    })

    const lookupCalls: string[][] = []
    const raw = createSession({
      selfId,
      organizationId: orgId,
      onEnded: () => {},
      ...net.options(selfId),
    })
    const membersCtrl = createMembers(orgId, () => {}, () => {}, {
      listMembers: async () => ok({ members: [selfMember, activeSender] }),
      changeRole: async () => ({ ok: false, kind: 'network' }),
      deactivateMember: async () => ({ ok: false, kind: 'network' }),
      createInvite: async () => ({ ok: false, kind: 'network' }),
      lookupAuthors: async (_org, body) => {
        lookupCalls.push([...body.ids])
        return ok({
          identities: body.ids
            .filter(id => id === deactivatedMentionId)
            .map(id => ({ id, name: '退職メンバー', deactivated: true })),
        })
      },
      baseUrl: () => 'https://example.test/',
    }, () => 'owner')
    await membersCtrl.load()

    net.lists[0].resolve(ok({ history_generation: hg, channels: [channel(chId, 'general')] }))
    net.socket.onReady()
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
        organization: makeOrgIdentity(orgId, '組織DeactMention', selfMember),
        selectedOrganizationId: orgId,
      },
    })
    try {
      await settle()
      flushSync()

      expect(lookupCalls.some(ids => ids.includes(deactivatedMentionId))).toBe(true)

      const mentionBtn = host.querySelector(`[data-message-id="${msgId}"] button.ui-message-body__mention--interactive`)!
      expect(mentionBtn.textContent).toBe('@退職メンバー')
      mentionBtn.click()
      await settle()
      flushSync()

      const popover = host.querySelector('dialog.ui-profile-popover')!
      expect(popover.open).toBe(true)
      expect(popover.querySelector('.ui-profile-popover__name')?.textContent).toBe('退職メンバー（無効）')
      const buttons = queryAll(popover, 'button').map(b => b.textContent?.trim())
      expect(buttons).not.toContain('ダイレクトメッセージを開く')
      expect(buttons).toContain('メンションする')
    } finally {
      await unmount(instance)
      raw.close()
      membersCtrl.close()
    }
  })
})
