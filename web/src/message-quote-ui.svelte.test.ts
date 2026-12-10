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

  it('Workspace regressions: Topic palette quote, Reply Browser Back view fence, pending Move fence, Delete fence, and pending Org-switch fence', async () => {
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
    const topicMsgId = '00000000-0000-4000-8000-000000000703'
    const replyRootAId = '00000000-0000-4000-8000-000000000704'
    const replyRootBId = '00000000-0000-4000-8000-000000000705'

    const historyStack: string[] = ['/o/org-a/c/ch-a']
    let historyIndex = 0
    const popListeners = new Set<() => void>()
    const navigation = createNavigation({
      location: { get href() { return historyStack[historyIndex] } },
      history: {
        state: null,
        pushState(_s: unknown, _t: string, url: string) {
          historyStack.splice(historyIndex + 1)
          historyStack.push(url)
          historyIndex = historyStack.length - 1
        },
        replaceState(_s: unknown, _t: string, url: string) {
          historyStack[historyIndex] = url
        },
      },
      innerWidth: 1280,
      addEventListener(type: string, listener: () => void) {
        if (type === 'popstate') popListeners.add(listener)
      },
      removeEventListener(type: string, listener: () => void) {
        if (type === 'popstate') popListeners.delete(listener)
      },
    } as unknown as NavigationBrowser)
    const browserBack = () => {
      if (historyIndex > 0) historyIndex -= 1
      for (const listener of popListeners) listener()
    }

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
        const messages = organizationId === 'org-a'
          ? [
              {
                ...record(5, 'ch-a'),
                id: replyRootAId,
                body: '返信親Aの本文',
              },
              {
                ...record(6, 'ch-a'),
                id: replyRootBId,
                body: '返信親Bの本文',
              },
              {
                ...record(7, 'ch-a'),
                id: topicMsgId,
                topic_id: topic1Id,
                body: `トピック内の本文 @{member:${mentionedId}}`,
                mentions: [{ member_id: mentionedId, name: '佐藤 花子' }],
              },
              {
                ...record(9, 'ch-a'),
                id: msgAId,
                body: `組織Aの本文 @{member:${mentionedId}}`,
                mentions: [{ member_id: mentionedId, name: '佐藤 花子' }],
              },
            ]
          : [
              {
                ...record(3, 'ch-b'),
                id: msgBId,
                body: '組織Bの本文',
              },
            ]
        const maxSeq = messages.at(-1)!.created_seq
        net.pages[channelId] = ok({
          history_generation: historyGeneration,
          as_of_seq: maxSeq,
          observed_seq: maxSeq,
          messages,
          has_more: false,
        })
        if (organizationId === 'org-a') {
          const topicMsg = messages.find(m => m.id === topicMsgId)!
          const rootA = messages.find(m => m.id === replyRootAId)!
          const rootB = messages.find(m => m.id === replyRootBId)!
          net.topicMessages[`${channelId}:${topic1Id}`] = ok({
            history_generation: historyGeneration,
            as_of_seq: 10,
            observed_seq: 10,
            messages: [topicMsg],
            has_more: false,
          })
          net.replyChains[`${channelId}:${replyRootAId}`] = ok({
            history_generation: historyGeneration,
            as_of_seq: 10,
            observed_seq: 10,
            root_id: replyRootAId,
            topic_id: null,
            chain_version: 10,
            messages: [rootA],
            has_more: false,
          })
          net.replyChains[`${channelId}:${replyRootBId}`] = ok({
            history_generation: historyGeneration,
            as_of_seq: 10,
            observed_seq: 10,
            root_id: replyRootBId,
            topic_id: null,
            chain_version: 10,
            messages: [rootB],
            has_more: false,
          })
        }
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
    const workspaceProps = $state({
      session: null as NonNullable<typeof auth.session> | null,
      selectedOrganizationId: undefined as string | undefined,
      members: null as NonNullable<typeof auth.members> | null,
      organization: null as typeof auth.organization,
    })
    const syncWorkspaceProps = () => {
      workspaceProps.session = auth.session
      workspaceProps.selectedOrganizationId = auth.selectedOrganizationId ?? undefined
      workspaceProps.members = auth.members
      workspaceProps.organization = auth.organization
    }
    const mountWorkspace = () => {
      syncWorkspaceProps()
      return mount(Workspace, {
        target: host as unknown as Element,
        props: {
          navigation,
          get session() { return workspaceProps.session! },
          get selectedOrganizationId() { return workspaceProps.selectedOrganizationId },
          get members() { return workspaceProps.members! },
          get organization() { return workspaceProps.organization },
          organizations: [orgAInfo, orgBInfo],
        },
      })
    }
    const openPalette = async () => {
      const openPaletteKey = new MiniDomEvent('keydown', { key: 'k', ctrlKey: true, bubbles: true, cancelable: true })
      dom.win.dispatchEvent(openPaletteKey)
      await settle()
    }
    const closePaletteIfOpen = async () => {
      const closeBtn = queryAll(host, 'dialog button').find(b => b.textContent?.trim() === '×')
      if (closeBtn) {
        closeBtn.click()
        await settle()
      }
    }
    const findQuoteOption = () =>
      queryAll(host, '[role="option"]').find(el => el.textContent?.includes('メッセージを引用'))
    const mainComposer = () =>
      host.querySelector('#main-content textarea') as unknown as HTMLTextAreaElement
    const replyComposer = () =>
      host.querySelector('#panel-content textarea') as unknown as HTMLTextAreaElement

    try {
      await auth.load()
      instance = mountWorkspace()
      const orgANet = nets.get('org-a')!
      orgANet.socket.onReady()
      orgANet.lists[0]?.resolve(ok({ history_generation: historyGeneration, channels: [chA] }))
      await settle()
      orgANet.subscribed('ch-a', 9)
      await settle()

      // 1. Regression (Move while palette quote is pending): open palette on msgA, Move arrives before dispatch -> fenced
      const rowA = host.querySelector(`[data-message-id="${msgAId}"] .ui-message-row`)!
      rowA.focus()
      await openPalette()
      const moveQuoteOption = findQuoteOption()
      expect(moveQuoteOption).toBeDefined()

      // Update Channel history before delivering Move so the Move-triggered history refresh
      // keeps msgA resolvable in Channel history with its new topic_id (proving the topic fence fires).
      if (orgANet.pages['ch-a']?.ok) {
        const updatedMessages = orgANet.pages['ch-a'].data.messages.map((m) =>
          m.id === msgAId ? { ...m, topic_id: topic2Id, version: 10 } : m,
        )
        orgANet.pages['ch-a'] = ok({
          ...orgANet.pages['ch-a'].data,
          as_of_seq: 10,
          observed_seq: 10,
          messages: updatedMessages,
        })
        orgANet.timelines['ch-a'] = ok({
          authors: { identities: [] },
          history_generation: historyGeneration,
          as_of_seq: 10,
          observed_seq: 10,
          has_more: false,
          items: updatedMessages
            .filter((m) => m.topic_id === null)
            .map((message) => ({ kind: 'message' as const, message })),
        })
      }
      orgANet.socket.onEvent({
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
      const movedMsgA = auth.session!.sync.channel('ch-a').timeline.messages.find(m => m.id === msgAId)
      expect(movedMsgA).toBeDefined()
      expect(movedMsgA?.deleted).toBe(false)
      expect(movedMsgA?.topic_id).toBe(topic2Id)
      expect(findQuoteOption()).toBeUndefined()
      moveQuoteOption?.click()
      await settle()
      expect(mainComposer().value).toBe('')
      expect(replyComposer()).toBeNull()

      // Close palette before next scenario
      await closePaletteIfOpen()

      // 2. Topic view palette action `メッセージを引用` quotes into the Topic Composer
      navigation.navigate({ type: 'topic', topicId: topic1Id, phone: false })
      flushSync()
      await settle()
      await settle()
      const topicRow = host.querySelector(`#main-content [data-message-id="${topicMsgId}"] .ui-message-row`)!
      expect(topicRow).not.toBeNull()
      topicRow.focus()
      await openPalette()
      const topicQuoteOption = findQuoteOption()
      expect(topicQuoteOption).toBeDefined()
      topicQuoteOption?.click()
      await settle()

      const topicDraft = mainComposer().value
      expect(topicDraft).toContain('> トピック内の本文 @佐藤 花子')
      expect(topicDraft).not.toContain('@{member:')
      expect(topicDraft).toContain(`/o/org-a/c/ch-a?m=${topicMsgId}&s=7`)
      expect(topicDraft).not.toContain(`/t/${topic1Id}`)
      expect(dom.doc.activeElement).toBe(mainComposer())

      // 3. Reply chain Browser Back: open palette from Reply chain B, Browser Back to chain A -> dropped, A's Composer untouched
      navigation.navigate({ type: 'channel', organizationId: 'org-a', channelId: 'ch-a' })
      flushSync()
      await settle()
      navigation.navigate({ type: 'reply', messageId: replyRootAId })
      flushSync()
      await settle()
      // Open chain B as a new history entry so Browser Back pops to chain A in the same Channel.
      navigation.openUrl({
        organizationId: 'org-a',
        channelId: 'ch-a',
        topicId: null,
        panel: `reply:${replyRootBId}`,
      })
      flushSync()
      await settle()
      await settle()
      const replyRowB = host.querySelector(`#panel-content [data-message-id="${replyRootBId}"] .ui-message-row`)!
      expect(replyRowB).not.toBeNull()
      replyRowB.focus()
      await openPalette()
      const replyBQuoteOption = findQuoteOption()
      expect(replyBQuoteOption).toBeDefined()

      // Browser Back returns to Reply chain A while the palette is still open.
      browserBack()
      await settle()
      expect(host.querySelector(`#panel-content [data-message-id="${replyRootAId}"]`)).not.toBeNull()
      expect(findQuoteOption()).toBeUndefined()
      replyBQuoteOption?.click()
      await settle()
      expect(replyComposer().value).toBe('')

      await closePaletteIfOpen()

      // 4. Regression (Organization switch while palette quote is pending): open palette in Org A, switch to Org B before dispatch -> fenced
      navigation.navigate({ type: 'channel', organizationId: 'org-a', channelId: 'ch-a' })
      await settle()
      const rowAForOrgSwitch = host.querySelector(`#main-content [data-message-id="${replyRootAId}"] .ui-message-row`)!
      expect(rowAForOrgSwitch).not.toBeNull()
      rowAForOrgSwitch.focus()
      await openPalette()
      const orgAQuoteOption = findQuoteOption()
      expect(orgAQuoteOption).toBeDefined()

      // Organization switches while the palette quote is still pending, keeping the same Channel id
      // and resolvable Message in state so only the Organization scope check can stop the quote.
      workspaceProps.selectedOrganizationId = 'org-b'
      navigation.navigate({ type: 'channel', organizationId: 'org-b', channelId: 'ch-a' })
      flushSync()
      const stillResolvableA = auth.session!.sync.channel('ch-a').timeline.messages.find(m => m.id === replyRootAId)
      expect(stillResolvableA).toBeDefined()
      expect(stillResolvableA?.deleted).toBe(false)
      expect(navigation.get().target?.channelId).toBe('ch-a')
      expect(findQuoteOption()).toBeUndefined()
      orgAQuoteOption?.click()
      await settle()
      // Org A's main draft must remain empty (late dispatch was fenced before unmount).
      expect(mainComposer().value).toBe('')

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
      expect(mainComposer().value).toBe('')

      // 5. Regression (Delete while palette quote is pending): open palette on Org B row, Delete arrives before dispatch -> fenced
      const rowB = host.querySelector(`[data-message-id="${msgBId}"] .ui-message-row`)!
      rowB.focus()
      await openPalette()
      const deleteQuoteOption = findQuoteOption()
      expect(deleteQuoteOption).toBeDefined()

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
      expect(findQuoteOption()).toBeUndefined()
      deleteQuoteOption?.click()
      await settle()
      expect(mainComposer().value).toBe('')
    } finally {
      if (instance) await unmount(instance)
      await auth.signOut()
      navigation.destroy()
    }
  })
})
