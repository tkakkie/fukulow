import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import * as api from './api'
import type { ListMessagesQuery, MessagePage, Result } from './api'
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
import { createSession } from './session'
import { installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import { topicsAdapter } from './topics.svelte'
import CopyLinkDialog from './ui/CopyLinkDialog.svelte'
import MessageBody from './ui/MessageBody.svelte'
import MessageRow from './ui/MessageRow.svelte'
import SearchAnchorStatus from './ui/SearchAnchorStatus.svelte'
import { unreadAdapter } from './unread.svelte'
import Workspace from './Workspace.svelte'

const dom = installMiniDom()
const srcDir = resolve(import.meta.dirname)

function readStyle(relPath: string): string {
  const source = readFileSync(join(srcDir, relPath), 'utf8')
  return [...source.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map((m) => m[1]).join('\n')
}

describe('Message link UI components', () => {
  it('MessageRow renders リンクをコピー after 返信, triggers on L key, and styles highlight via aria-current="true"', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const oncopylink = vi.fn()
    const onopenreplies = vi.fn()
    const onrowfocus = vi.fn()
    const state = $state({
      highlighted: true,
      deletedPlaceholder: false,
      pendingStatus: undefined as 'sending' | undefined,
      rovingTabindex: 0 as 0 | -1,
    })

    const instance = mount(MessageRow, {
      target: host as unknown as Element,
      props: {
        body: 'テストメッセージ',
        bodyId: 'm1',
        focusable: true,
        get rovingTabindex() { return state.rovingTabindex },
        get highlighted() { return state.highlighted },
        get deletedPlaceholder() { return state.deletedPlaceholder },
        get pendingStatus() { return state.pendingStatus },
        onopenreplies,
        oncopylink,
        onrowfocus,
      },
    })
    try {
      flushSync()
      const article = host.querySelector('article.ui-message-row')!
      expect(article.getAttribute('aria-current')).toBe('true')

      const buttons = queryAll(host, 'footer button')
      expect(buttons.map(b => b.textContent?.trim())).toEqual(['返信', 'リンクをコピー'])
      // Active row puts リンクをコピー in Tab order via linkTabindex; inactive row uses -1.
      expect(buttons[1].getAttribute('tabindex')).toBe('0')

      // Focusing a descendant inside the active roving row notifies onrowfocus so virtual scroll cannot move rovingTabindex away.
      buttons[1].dispatchEvent(new MiniDomEvent('focusin', { bubbles: true }))
      expect(onrowfocus).toHaveBeenCalledTimes(1)

      state.rovingTabindex = -1
      flushSync()
      expect(queryAll(host, 'footer button')[1].getAttribute('tabindex')).toBe('-1')
      // Focusing a descendant inside an inactive row (e.g. pointer reply button) does not hijack rovingTabindex.
      buttons[0].dispatchEvent(new MiniDomEvent('focusin', { bubbles: true }))
      expect(onrowfocus).toHaveBeenCalledTimes(1)
      state.rovingTabindex = 0
      flushSync()

      buttons[1].click()
      expect(oncopylink).toHaveBeenCalledTimes(1)

      const keyEvent = new MiniDomEvent('keydown', { key: 'l', bubbles: true, cancelable: true })
      article.dispatchEvent(keyEvent)
      expect(keyEvent.defaultPrevented).toBe(true)
      expect(oncopylink).toHaveBeenCalledTimes(2)

      state.highlighted = false
      flushSync()
      expect(article.getAttribute('aria-current')).toBeNull()

      // Pending and deleted rows do not show リンクをコピー
      state.pendingStatus = 'sending'
      flushSync()
      expect(queryAll(host, 'footer button').some(b => b.textContent?.includes('リンクをコピー'))).toBe(false)

      state.pendingStatus = undefined
      state.deletedPlaceholder = true
      flushSync()
      expect(queryAll(host, 'footer button')).toHaveLength(0)

      const css = readStyle('ui/MessageRow.svelte')
      expect(css).toMatch(/\.ui-message-row\[aria-current='true'\][\s\S]*var\(--tint\)/)
    } finally {
      await unmount(instance)
    }
  })

  it('MessageBody opens same-origin valid app URLs in place and keeps external/non-app URLs in a new tab', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onnavigate = vi.fn()
    const body = [
      'https://chat.example/o/org-1/c/ch-1?m=m1&s=5',
      'https://chat.example/o/org-1/c/ch-1?m=m1',
      'https://chat.example/o/org-1/c/ch-1?m=m1&s=0',
      'https://chat.example/api/v1/health',
      'https://external.example/o/org-1/c/ch-1?m=m1&s=5',
      'mailto:test@example.com',
    ].join(' ')

    const instance = mount(MessageBody, {
      target: host as unknown as Element,
      props: {
        body,
        bodyId: 'm-links',
        origin: 'https://chat.example',
        onnavigate,
      },
    })
    try {
      flushSync()
      const links = queryAll(host, 'a')
      expect(links).toHaveLength(6)

      // Same-origin valid app URL: no target="_blank", no rel, navigates in place
      expect(links[0].getAttribute('target')).toBeNull()
      expect(links[0].getAttribute('rel')).toBeNull()
      const click = new MiniDomEvent('click', { bubbles: true, cancelable: true })
      links[0].dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
      expect(onnavigate).toHaveBeenCalledWith({
        organizationId: 'org-1',
        channelId: 'ch-1',
        topicId: null,
        panel: null,
        messageLink: { messageId: 'm1', createdSeq: 5 },
      })

      // Malformed same-origin message links, non-app URLs, external URLs, and mailto keep target="_blank" rel="noopener noreferrer"
      for (const link of links.slice(1)) {
        expect(link.getAttribute('target')).toBe('_blank')
        expect(link.getAttribute('rel')).toBe('noopener noreferrer')
      }
    } finally {
      await unmount(instance)
    }
  })

  it('CopyLinkDialog shows the URL in a read-only Input with 閉じる button', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onclose = vi.fn()
    const url = 'https://chat.example/o/org-1/c/ch-1?m=m1&s=5'

    const instance = mount(CopyLinkDialog, {
      target: host as unknown as Element,
      props: { open: true, url, onclose },
    })
    try {
      flushSync()
      const input = host.querySelector('input') as unknown as HTMLInputElement
      expect(input).not.toBeNull()
      expect(input.value).toBe(url)
      expect(input.readOnly).toBe(true)

      const closeBtn = queryAll(host, 'button').find(b => b.textContent?.trim() === '閉じる')
      expect(closeBtn).toBeDefined()
      closeBtn!.click()
      expect(onclose).toHaveBeenCalledTimes(1)
    } finally {
      await unmount(instance)
    }
  })

  it('SearchAnchorStatus renders not-found status text without alert role or retry when source is link', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const instance = mount(SearchAnchorStatus, {
      target: host as unknown as Element,
      props: {
        search: {
          target: { channelId: 'ch-1', messageId: 'm1', createdSeq: 5, source: 'link' },
          view: {
            target: { channelId: 'ch-1', messageId: 'm1', createdSeq: 5, source: 'link' },
            visit: Symbol(),
            status: 'missing',
            messages: [],
            lines: [],
            hasOlder: false,
            hasNewer: false,
            detached: false,
            paging: false,
            reply: undefined,
            pageError: undefined,
            asOfSeq: undefined,
          },
          retry: vi.fn(),
          loadOlder: vi.fn(),
          loadNewer: vi.fn(),
          latest: vi.fn(),
        },
        onlatest: vi.fn(),
      },
    })
    try {
      flushSync()
      const msg = host.querySelector('.ui-status-banner__message')!
      expect(msg.textContent?.trim()).toBe('リンク先のメッセージは見つかりませんでした。')
      expect(msg.getAttribute('role')).toBeNull()
      expect(queryAll(host, 'button')).toHaveLength(0)
    } finally {
      await unmount(instance)
    }
  })

  it('real Organization switch with a held Message link response keeps route and rendered state on the new Organization', async () => {
    const historyGeneration = '00000000-0000-4000-8000-000000000515'
    const capabilities = {
      can_create_channels: { allowed: true },
      can_invite: { allowed: false },
      can_deactivate_members: { allowed: false },
      can_manage_roles: { allowed: false },
    }
    const self = { id: 'me', name: '自分', role: 'member' as const }
    const orgAInfo = { organization_id: 'org-a', name: '組織A', capabilities }
    const orgBInfo = { organization_id: 'org-b', name: '組織B', capabilities }
    let href = '/o/org-a/c/ch-a?m=msg-a&s=7'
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

    const nets = new Map<string, ReturnType<typeof fakeNetwork>>()
    const rawSessions = new Map<string, ReturnType<typeof createSession>>()
    let resolveOrgALinkRead!: (result: Result<MessagePage>) => void
    let orgALinkReadStarted = false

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
      openSession(selfId, onEnded, organizationId, _drafts, _onIdentity, initialRole, accountSignal, _canCreate, initialChannels, initialSelection) {
        const net = fakeNetwork()
        const channelId = organizationId === 'org-a' ? 'ch-a' : 'ch-b'
        net.timelines[channelId] = ok({
          authors: { identities: [] },
          history_generation: historyGeneration,
          as_of_seq: 7,
          observed_seq: 7,
          has_more: false,
          items: [{
            kind: 'message',
            message: {
              ...record(7, channelId),
              id: organizationId === 'org-a' ? 'msg-a' : 'msg-b',
              body: organizationId === 'org-a' ? '組織Aのメッセージ' : '組織Bのメッセージ',
            },
          }],
        })
        nets.set(organizationId, net)
        const netOpts = net.options(selfId)
        const syncOpts = netOpts.sync!
        const syncApi = syncOpts.api!
        const origListMessages = syncApi.listMessages
        const listMessages = (channel: string, query?: ListMessagesQuery, signal?: AbortSignal) => {
          if (organizationId === 'org-a' && query?.before_seq === 8 && query?.limit === 1) {
            orgALinkReadStarted = true
            return new Promise<Result<MessagePage>>(resolve => { resolveOrgALinkRead = resolve })
          }
          return origListMessages(channel, query, signal)
        }
        const raw = createSession({
          selfId,
          onEnded,
          organizationId,
          initialRole,
          accountSignal,
          initialChannels,
          ...netOpts,
          sync: { ...syncOpts, api: { ...syncApi, listMessages } },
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
    try {
      await auth.load()
      const orgANet = nets.get('org-a')!
      const orgAMessageLink = rawSessions.get('org-a')!.messageLink
      instance = mount(Workspace, {
        target: host as unknown as Element,
        props: {
          navigation,
          session: auth.session!,
          selectedOrganizationId: auth.selectedOrganizationId,
          members: auth.members!,
          organization: auth.organization,
        },
      })
      orgANet.socket.onReady()
      orgANet.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('ch-a', 'org-a-chan')] }))
      await settle()

      expect(orgALinkReadStarted).toBe(true)
      expect(orgAMessageLink.get().status).toBe('loading')

      // Real Organization switch to Org B while Org A's Message link fetch is still held.
      await unmount(instance)
      instance = null
      navigation.navigate({ type: 'channel', organizationId: 'org-b', channelId: 'ch-b' })
      await auth.selectOrganization('org-b')
      const orgBNet = nets.get('org-b')!
      instance = mount(Workspace, {
        target: host as unknown as Element,
        props: {
          navigation,
          session: auth.session!,
          selectedOrganizationId: auth.selectedOrganizationId,
          members: auth.members!,
          organization: auth.organization,
        },
      })
      orgBNet.socket.onReady()
      orgBNet.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('ch-b', 'org-b-chan')] }))
      await settle()

      // Resolve the held Org A response after the switch.
      resolveOrgALinkRead(ok({
        messages: [{ ...record(7, 'ch-a'), id: 'msg-a', body: '組織Aのメッセージ' }],
        has_more: false,
        as_of_seq: 7,
        observed_seq: 7,
        history_generation: historyGeneration,
      }))
      await settle()

      // Route, rendered state, and retired controller state must stay on Org B / idle.
      expect(navigation.get().target).toEqual({
        organizationId: 'org-b',
        channelId: 'ch-b',
        topicId: null,
        panel: null,
      })
      expect(host.textContent).toContain('組織Bのメッセージ')
      expect(host.textContent).not.toContain('組織Aのメッセージ')
      expect(host.textContent).not.toContain('リンク先のメッセージは見つかりませんでした。')
      expect(orgAMessageLink.get().status).toBe('idle')
    } finally {
      if (instance) await unmount(instance)
      await auth.signOut()
      navigation.destroy()
    }
  })
})
