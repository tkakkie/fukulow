import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import * as api from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { createAuth } from './auth.svelte'
import { watchAuthorScope } from './author-lookup-scope'
import { createChannelMembers } from './channel-members'
import { channelsAdapter } from './channels.svelte'
import { createMembers, watchMemberAccess } from './members'
import { membersAdapter } from './members.svelte'
import { messageLinkAdapter } from './message-link.svelte'
import { createNavigation, type NavigationBrowser } from './navigation'
import { navigationTargetsAdapter } from './navigation-targets.svelte'
import { repliesAdapter } from './replies.svelte'
import { createSession } from './session'
import { installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import Timeline from './Timeline.svelte'
import { topicsAdapter } from './topics.svelte'
import MessageRow from './ui/MessageRow.svelte'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom()

describe('Quote UI and regressions (#1553)', () => {
  it('MessageRow renders 引用 on confirmed rows, triggers on Q only when row is target, and hides on pending/failed/deleted/disabled rows', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onquote = vi.fn()
    const oncopylink = vi.fn()
    const onopenreplies = vi.fn()
    const state = $state({
      allowQuote: true,
      deletedPlaceholder: false,
      pendingStatus: undefined as 'sending' | 'throttled' | 'failed' | undefined,
      rovingTabindex: 0 as 0 | -1,
    })

    const instance = mount(MessageRow, {
      target: host as unknown as Element,
      props: {
        body: '引用テスト本文',
        bodyId: 'm1',
        focusable: true,
        get rovingTabindex() { return state.rovingTabindex },
        get deletedPlaceholder() { return state.deletedPlaceholder },
        get pendingStatus() { return state.pendingStatus },
        onopenreplies,
        get onquote() { return state.allowQuote ? onquote : undefined },
        oncopylink,
      },
    })
    try {
      flushSync()
      const article = host.querySelector('article.ui-message-row')!
      const buttons = queryAll(host, 'footer button')
      expect(buttons.map(b => b.textContent?.trim())).toEqual(['返信', '引用', 'リンクをコピー'])
      expect(buttons[1].getAttribute('tabindex')).toBe('0')

      // Inactive row keeps 引用 out of Tab order
      state.rovingTabindex = -1
      flushSync()
      expect(queryAll(host, 'footer button')[1].getAttribute('tabindex')).toBe('-1')
      state.rovingTabindex = 0
      flushSync()

      // Clicking 引用 triggers onquote
      queryAll(host, 'footer button')[1].click()
      expect(onquote).toHaveBeenCalledTimes(1)

      // Pressing Q on the row itself triggers onquote
      const qKey = new MiniDomEvent('keydown', { key: 'q', bubbles: true, cancelable: true })
      article.dispatchEvent(qKey)
      expect(qKey.defaultPrevented).toBe(true)
      expect(onquote).toHaveBeenCalledTimes(2)

      // Pressing Q on a control inside the row does NOT trigger onquote (docs/ui.md §9)
      const innerQ = new MiniDomEvent('keydown', { key: 'q', bubbles: true, cancelable: true })
      queryAll(host, 'footer button')[1].dispatchEvent(innerQ)
      expect(onquote).toHaveBeenCalledTimes(2)

      // Disabled Composer (onquote omitted): button hidden and Q is a no-op
      state.allowQuote = false
      flushSync()
      expect(queryAll(host, 'footer button').map(b => b.textContent?.trim())).toEqual(['返信', 'リンクをコピー'])
      const disabledQ = new MiniDomEvent('keydown', { key: 'q', bubbles: true, cancelable: true })
      article.dispatchEvent(disabledQ)
      expect(disabledQ.defaultPrevented).toBe(false)
      expect(onquote).toHaveBeenCalledTimes(2)

      // Pending, throttled, failed and deleted rows do not show 引用
      state.allowQuote = true
      for (const pendingStatus of ['sending', 'throttled', 'failed'] as const) {
        state.pendingStatus = pendingStatus
        flushSync()
        expect(queryAll(host, 'footer button').some(b => b.textContent?.trim() === '引用')).toBe(false)
      }

      state.pendingStatus = undefined
      state.deletedPlaceholder = true
      flushSync()
      expect(queryAll(host, 'footer button')).toHaveLength(0)
    } finally {
      await unmount(instance)
    }
  })

  it('Timeline inserts quote at caret without replacing existing draft, neutralizes Mentions, and disables 引用 when Composer is disabled', async () => {
    const net = fakeNetwork()
    const memberId = '00000000-0000-4000-8000-000000000077'
    const orgId = '00000000-0000-4000-8000-000000000101'
    const channelId = '00000000-0000-4000-8000-000000000202'
    const msg = {
      ...record(5, channelId),
      id: '00000000-0000-4000-8000-000000000303',
      body: `確認お願い @{member:${memberId}}\n2行目`,
      mentions: [{ member_id: memberId, name: '田中' }],
    }
    net.pages[channelId] = ok({
      history_generation: msg.history_generation,
      as_of_seq: 5,
      observed_seq: 5,
      messages: [msg],
      has_more: false,
    })
    const raw = createSession({ selfId: 'u1', onEnded: vi.fn(), organizationId: orgId, ...net.options('u1') })
    net.lists[0].resolve(ok({ history_generation: msg.history_generation, channels: [channel(channelId)] }))
    net.socket.onReady()
    await settle()
    net.subscribed(channelId, 5)
    const sync = syncAdapter(raw.sync)
    const ch = sync.channel(channelId)
    await settle()

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const state = $state({
      sendDisabled: false,
      archived: false,
      organizationUnavailable: false,
    })
    const formatQuote = (cid: string, m: api.Message) =>
      `> ${(m.body ?? '').replace(`@{member:${memberId}}`, '@田中 美咲').split('\n').join('\n> ')}\nhttps://chat.example.invalid/o/${orgId}/c/${cid}?m=${m.id}&s=${m.created_seq}\n\n`

    const instance = mount(Timeline, {
      target: host as unknown as Element,
      props: {
        channel: ch,
        channelId,
        selfId: 'u1',
        get sendDisabled() { return state.sendDisabled },
        get archived() { return state.archived },
        get organizationUnavailable() { return state.organizationUnavailable },
        formatQuote,
      },
    })
    try {
      await settle()
      ch.setDraft('前置き\n続き')
      flushSync()
      const textarea = host.querySelector('textarea') as unknown as HTMLTextAreaElement
      textarea.selectionStart = 4
      textarea.selectionEnd = 4

      const quoteBtn = queryAll(host, 'article.ui-message-row footer button').find(b => b.textContent?.trim() === '引用')!
      expect(quoteBtn).toBeDefined()
      quoteBtn.click()
      await settle()

      expect(ch.composer.draft).toBe(
        `前置き\n> 確認お願い @田中 美咲\n> 2行目\nhttps://chat.example.invalid/o/${orgId}/c/${channelId}?m=${msg.id}&s=5\n\n続き`,
      )
      expect(ch.composer.draft).not.toContain('@{member:')
      expect(dom.doc.activeElement).toBe(textarea)

      // Archived / inactive DM peer (sendDisabled): 引用 is hidden
      state.archived = true
      state.sendDisabled = true
      flushSync()
      expect(queryAll(host, 'article.ui-message-row footer button').some(b => b.textContent?.trim() === '引用')).toBe(false)

      // Organization unavailable (C10): 引用 is hidden
      state.archived = false
      state.sendDisabled = false
      state.organizationUnavailable = true
      flushSync()
      expect(queryAll(host, 'article.ui-message-row footer button').some(b => b.textContent?.trim() === '引用')).toBe(false)
    } finally {
      await unmount(instance)
      raw.close()
    }
  })

  it('Workspace regressions: Move keeps canonical link, Delete fences palette quote, and Org switch fences stale drafts', async () => {
    const historyGeneration = record(9, 'ch-a').history_generation
    const capabilities = {
      can_create_channels: { allowed: true },
      can_invite: { allowed: false },
      can_deactivate_members: { allowed: false },
      can_manage_roles: { allowed: false },
    }
    const self: api.Member = { id: 'u1', name: 'Owner', role: 'owner' }
    const mentionedId = '00000000-0000-4000-8000-000000000088'
    const orgAInfo = { organization_id: 'org-a', name: '組織A', capabilities }
    const orgBInfo = { organization_id: 'org-b', name: '組織B', capabilities }
    const chA = channel('ch-a', 'general')
    const chB = channel('ch-b', 'general-b')
    const topic1Id = '00000000-0000-4000-8000-000000000601'
    const topic2Id = '00000000-0000-4000-8000-000000000602'
    const msgAId = '00000000-0000-4000-8000-000000000701'
    const msgBId = '00000000-0000-4000-8000-000000000702'

    let href = `/o/org-a/c/ch-a`
    const navigation = createNavigation({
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

    const rawSessions = new Map<string, ReturnType<typeof createSession>>()
    const nets = new Map<string, ReturnType<typeof fakeNetwork>>()

    const auth = createAuth({
      restore: async () => ({
        screen: 'app',
        identity: {
          account: { id: 'acct-1', email: 'a@example.invalid' },
          organizations: [orgAInfo, orgBInfo],
        },
      }),
      signIn: vi.fn(),
      setupAndSignIn: vi.fn(),
      signOut: async () => true,
      getOrganization: async (id) => ok({
        organization: id === 'org-a' ? orgAInfo : orgBInfo,
        member: self,
      }),
      openSession(selfId, onEnded, organizationId, drafts, _onIdentity, initialRole, accountSignal, _canCreate, initialChannels, initialSelection) {
        const net = fakeNetwork()
        const channelId = organizationId === 'org-a' ? 'ch-a' : 'ch-b'
        const msg = organizationId === 'org-a'
          ? {
              ...record(9, 'ch-a'),
              id: msgAId,
              body: `組織Aの本文 @{member:${mentionedId}}`,
              mentions: [{ member_id: mentionedId, name: '佐藤 花子' }],
            }
          : {
              ...record(3, 'ch-b'),
              id: msgBId,
              body: '組織Bの本文',
            }
        net.timelines[channelId] = ok({
          authors: { identities: [] },
          history_generation: historyGeneration,
          as_of_seq: msg.created_seq,
          observed_seq: msg.created_seq,
          has_more: false,
          items: [{ kind: 'message', message: msg }],
        })
        net.pages[channelId] = ok({
          history_generation: historyGeneration,
          as_of_seq: msg.created_seq,
          observed_seq: msg.created_seq,
          messages: [msg],
          has_more: false,
        })
        nets.set(organizationId, net)
        const netOpts = net.options(selfId)
        const raw = createSession({
          selfId,
          onEnded,
          organizationId,
          initialRole,
          accountSignal,
          initialChannels,
          ...netOpts,
          sync: { ...netOpts.sync, drafts },
          ...initialSelection,
        })
        rawSessions.set(organizationId, raw)
        const channelMembers = createChannelMembers(organizationId, channelId, vi.fn(), {
          ...api,
          listChannelMembers: async () => ok({ members: [{ ...self, manager: false }] }),
        })
        return {
          channels: channelsAdapter(raw.channels),
          sync: syncAdapter(raw.sync),
          topics: (id: string) => topicsAdapter(raw.topics, id),
          replies: (id: string) => repliesAdapter(raw.replies, id),
          unread: (id: string) => unreadAdapter(raw.unread, id),
          navigationTargets: navigationTargetsAdapter(raw.navigationTargets),
          messageLink: messageLinkAdapter(raw.messageLink),
          channelMembers: vi.fn(() => channelMembers),
          memberListAccess: raw.memberListAccess,
          watchAuthors: (authors) => watchAuthorScope(raw.channels, raw.sync, authors),
          holdActivity: raw.holdActivity,
          onMemberListRefresh: (refresh, onDirectoryLoad) => watchMemberAccess(raw.channels, raw.sync, refresh, { onDirectoryLoad }),
          close() { channelMembers.close(); raw.close() },
        }
      },
      openMembers(organizationId, onEnded, onUnavailable, memberListAccess) {
        const controller = createMembers(organizationId, onEnded, onUnavailable, {
          listMembers: vi.fn(async () => ok({ members: [self] })),
          lookupAuthors: vi.fn(async () => ok({ identities: [] })),
          changeRole: vi.fn(),
          deactivateMember: vi.fn(),
          createInvite: vi.fn(),
          baseUrl: () => '',
        }, memberListAccess)
        return membersAdapter(controller)
      },
    }, navigation)

    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    let instance: ReturnType<typeof mount> | null = null
    const mountWorkspace = () => mount(Workspace, {
      target: host as unknown as Element,
      props: {
        navigation,
        session: auth.session!,
        selectedOrganizationId: auth.selectedOrganizationId,
        members: auth.members!,
        organization: auth.organization,
        organizations: [orgAInfo, orgBInfo],
      },
    })
    try {
      await auth.load()
      instance = mountWorkspace()
      const orgANet = nets.get('org-a')!
      orgANet.socket.onReady()
      orgANet.lists[0]?.resolve(ok({ history_generation: historyGeneration, channels: [chA] }))
      await settle()
      orgANet.subscribed('ch-a', 9)
      await settle()

      // 1. Quote via Q shortcut on Org A's message neutralizes Mention and inserts canonical link (no topic_id)
      const rowA = host.querySelector(`[data-message-id="${msgAId}"] .ui-message-row`)!
      rowA.focus()
      const qEvent = new MiniDomEvent('keydown', { key: 'q', bubbles: true, cancelable: true })
      rowA.dispatchEvent(qEvent)
      await settle()

      const orgAComposer = host.querySelector('#main-content textarea') as unknown as HTMLTextAreaElement
      const orgADraft = orgAComposer.value
      expect(orgADraft).toContain('> 組織Aの本文 @佐藤 花子')
      expect(orgADraft).not.toContain('@{member:')
      expect(orgADraft).toContain(`/o/org-a/c/ch-a?m=${msgAId}&s=9`)
      expect(orgADraft).not.toContain(`/t/${topic1Id}`)

      // 2. Regression (Organization switch): switching to Org B keeps Org B's draft clean (no stale Org A quote)
      await unmount(instance)
      instance = null
      navigation.navigate({ type: 'channel', organizationId: 'org-b', channelId: 'ch-b' })
      await auth.selectOrganization('org-b')
      instance = mountWorkspace()
      const orgBNet = nets.get('org-b')!
      orgBNet.socket.onReady()
      orgBNet.lists[0]?.resolve(ok({ history_generation: historyGeneration, channels: [chB] }))
      await settle()
      orgBNet.subscribed('ch-b', 3)
      await settle()
      const orgBComposer = () => host.querySelector('#main-content textarea') as unknown as HTMLTextAreaElement
      expect(orgBComposer().value).toBe('')

      // 3. Regression (Delete): open command palette while Org B row is focused, then delete arrives before dispatch -> fenced
      const rowB = host.querySelector(`[data-message-id="${msgBId}"] .ui-message-row`)!
      rowB.focus()
      const openPaletteKey = new MiniDomEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
      dom.win.dispatchEvent(openPaletteKey)
      await settle()

      const quoteOption = queryAll(host, '[role="option"]').find(el => el.textContent?.includes('メッセージを引用'))
      expect(quoteOption).toBeDefined()

      // Server broadcasts deletion of msgB before user clicks the palette option
      orgBNet.socket.onEvent({
        type: 'message',
        kind: 'delete',
        seq: 4,
        message: {
          ...record(3, 'ch-b'),
          id: msgBId,
          body: undefined,
          deleted: true,
          version: 4,
        },
      })
      await settle()

      quoteOption?.click()
      await settle()
      // Fenced: deleted message body must NOT be inserted into Org B's draft
      expect(orgBComposer().value).toBe('')

      // 4. Regression (Move): switch back to Org A, move msgA to topic2; draft is preserved across Org switch with immutable created_seq=9
      await unmount(instance)
      instance = null
      navigation.navigate({ type: 'channel', organizationId: 'org-a', channelId: 'ch-a' })
      await auth.selectOrganization('org-a')
      instance = mountWorkspace()
      const orgANet2 = nets.get('org-a')!
      orgANet2.socket.onReady()
      orgANet2.lists[0]?.resolve(ok({ history_generation: historyGeneration, channels: [chA] }))
      await settle()
      orgANet2.subscribed('ch-a', 9)
      await settle()
      orgANet2.socket.onEvent({
        type: 'message',
        kind: 'move',
        seq: 10,
        version: 10,
        channel_id: 'ch-a',
        root_id: msgAId,
        history_generation: historyGeneration,
        source_topic_id: null,
        destination_topic_id: topic2Id,
        operation_id: 'move-10',
      })
      await settle()
      expect((host.querySelector('#main-content textarea') as unknown as HTMLTextAreaElement).value).toContain(
        `/o/org-a/c/ch-a?m=${msgAId}&s=9`,
      )
    } finally {
      if (instance) await unmount(instance)
      await auth.signOut()
      navigation.destroy()
    }
  })
})
