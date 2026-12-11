import { flushSync, mount, tick, unmount } from 'svelte'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { Message, MessagePage, ReplyChainPage, Result } from './api'
import { initialAnnouncementState, stepAnnouncements } from './announcements'
import { getShortcutGroups } from './keymap-format'
import { matchMessageRowShortcut } from './keymap-match'
import { messageDeleteAdapter } from './message-delete.svelte'
import { messageEditAdapter } from './message-edit.svelte'
import { tokenizeMessageBody } from './message-format'
import { repliesAdapter, type RepliesAdapter } from './replies.svelte'
import { searchAnchorAdapter } from './search-anchor.svelte'
import { createSession } from './session'
import { buttonsByText, installMiniDom, MiniDomEvent, queryAll, type MiniDomOptions } from './svelte-dom-test-helpers'
import {
  createTopicWorkspaceNavigation,
  createTopicWorkspaceSession,
  HISTORY_GENERATION,
  topicSummaryItem,
  topicWorkspaceOrganization,
} from './topic-workspace-test-helpers'
import SearchResults from './SearchResults.svelte'
import DeleteMessageDialog from './ui/DeleteMessageDialog.svelte'
import MessageRow from './ui/MessageRow.svelte'
import Workspace from './Workspace.svelte'

const DOM_OPTIONS: MiniDomOptions = {
  observers: true,
  initialScrollHeight: 600,
  initialClientHeight: 600,
  zeroRect: true,
  stopBubbleAtDocument: true,
  invokeDelegatedProp: true,
  allowDetachedFocus: true,
  dispatchFocusIn: false,
  clickSubmit: 'always',
}

const dom = installMiniDom(DOM_OPTIONS)
let prevComputedStyle: unknown

beforeAll(() => {
  prevComputedStyle = (globalThis as { getComputedStyle?: unknown }).getComputedStyle
  ;(globalThis as { getComputedStyle?: unknown }).getComputedStyle = () => ({ overflowY: 'visible' })
})

afterAll(() => {
  if (prevComputedStyle === undefined) delete (globalThis as { getComputedStyle?: unknown }).getComputedStyle
  else (globalThis as { getComputedStyle?: unknown }).getComputedStyle = prevComputedStyle
})

const withDom = async <T>(fn: (doc: typeof dom.doc) => Promise<T>): Promise<T> => fn(dom.doc)

describe('Edit and Delete UI components (#287)', () => {
  it('shows (編集済み) in MessageRow and SearchResults, and does not announce in-place edits as new Messages', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)

      const row = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          senderName: 'Alice',
          createdAt: '2026-01-01T00:00:00Z',
          editedAt: '2026-01-02T00:00:00Z',
          body: 'edited body',
          focusable: true,
          rovingTabindex: 0,
        },
      })
      flushSync()
      expect(host.textContent).toContain('(編集済み)')
      unmount(row)

      const searchHost = doc.createElement('div')
      doc.body.appendChild(searchHost)
      const search = mount(SearchResults, {
        target: searchHost as unknown as HTMLElement,
        props: {
          state: {
            open: true,
            conversation: null,
            scope: null,
            input: 'edited',
            submittedQuery: 'edited',
            status: 'results',
            items: [
              {
                channel_kind: 'channel',
                message: {
                  ...record(1),
                  body: 'edited search hit',
                  edited_at: '2026-01-02T00:00:00Z',
                  history_generation: HISTORY_GENERATION,
                },
              },
            ],
            nextCursor: null,
            retryable: false,
            minLength: null,
            loadMoreError: null,
            openNotice: null,
          },
          resolveContext: () => '# general',
          resolveSender: () => 'Alice',
          onopenresult: () => {},
          onloadmore: () => {},
          onretry: () => {},
        },
      })
      flushSync()
      expect(searchHost.textContent).toContain('(編集済み)')
      unmount(search)

      // In-place edit preserves created_seq, so announcements never announce it as a new Message.
      let ann = initialAnnouncementState()
      const baseMsg = { id: 'm1', created_seq: 1, sender: 'other', body: 'original' }
      ann = stepAnnouncements(ann, {
        type: 'view_changed',
        viewId: 'c1',
        kind: 'channel',
        name: 'general',
      }).state
      ann = stepAnnouncements(ann, {
        type: 'timeline_updated',
        viewId: 'c1',
        status: 'ready',
        live: true,
        messages: [baseMsg],
        selfId: 'me',
        nowMs: 1000,
      }).state
      const afterEdit = stepAnnouncements(ann, {
        type: 'timeline_updated',
        viewId: 'c1',
        status: 'ready',
        live: true,
        messages: [{ ...baseMsg, body: 'edited in place' }],
        selfId: 'me',
        nowMs: 5000,
      })
      expect(afterEdit.announcement).toBeNull()
    })
  })

  it('renders deleted chain root placeholder without sender, time, Reactions or actions', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const inst = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          deletedPlaceholder: true,
          senderName: 'Alice',
          createdAt: '2026-01-01T00:00:00Z',
          body: 'should not show',
          reactions: [{ emoji: '👍', count: 2, reactedByMe: true, pending: false }],
          onedit: vi.fn(),
          ondelete: vi.fn(),
          onopenreplies: vi.fn(),
        },
      })
      flushSync()
      expect(host.textContent).toContain('このメッセージは削除されました')
      expect(host.textContent).not.toContain('Alice')
      expect(host.textContent).not.toContain('should not show')
      expect(host.querySelectorAll('button')).toHaveLength(0)
      expect(host.querySelectorAll('time')).toHaveLength(0)
      unmount(inst)
    })
  })

  it('handles inline Edit IME safety, Enter save, Shift+Enter newline, Esc cancel with row focus return, and virtual row recycling', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const rowState = $state({ editing: true, draft: 'initial' })
      const oneditinput = vi.fn((v: string) => { rowState.draft = v })
      const oneditsave = vi.fn()
      const oneditcancel = vi.fn(() => { rowState.editing = false })

      const inst = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          senderName: 'Alice',
          createdAt: '2026-01-01T00:00:00Z',
          body: 'initial',
          focusable: true,
          rovingTabindex: 0,
          get editing() { return rowState.editing },
          get editDraft() { return rowState.draft },
          oneditinput,
          oneditsave,
          oneditcancel,
        },
      })
      flushSync()

      const textarea = host.querySelector('textarea')
      expect(textarea).not.toBeNull()
      // No Mention candidates listbox in edit form
      expect(host.querySelector('[role="listbox"]')).toBeNull()

      // IME composing Enter & Escape are ignored
      textarea!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
      textarea!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', keyCode: 229, bubbles: true }))
      textarea!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
      expect(oneditsave).not.toHaveBeenCalled()
      expect(oneditcancel).not.toHaveBeenCalled()

      // Shift+Enter does not save
      textarea!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', shiftKey: true, bubbles: true }))
      expect(oneditsave).not.toHaveBeenCalled()

      // Plain Enter saves
      textarea!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true }))
      expect(oneditsave).toHaveBeenCalledTimes(1)

      // Esc cancels and returns focus to the row
      textarea!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Escape', bubbles: true }))
      flushSync()
      await tick()
      await settle()
      expect(oneditcancel).toHaveBeenCalledTimes(1)
      expect(host.querySelector('textarea')).toBeNull()
      expect(doc.activeElement?.tagName).toBe('ARTICLE')

      // Virtual row recycling: unmount and remount with controller-held draft preserves typed text
      unmount(inst)
      const remounted = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          senderName: 'Alice',
          createdAt: '2026-01-01T00:00:00Z',
          body: 'initial',
          focusable: true,
          rovingTabindex: 0,
          editing: true,
          editDraft: 'persisted across recycle',
          oneditinput,
          oneditsave,
          oneditcancel,
        },
      })
      flushSync()
      expect((host.querySelector('textarea') as unknown as { value: string }).value).toBe('persisted across recycle')
      unmount(remounted)
    })
  })

  it('DeleteMessageDialog renders native dialog, warns no undo, focuses Cancel by default, and displays errors/conflicts', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const onconfirm = vi.fn()
      const oncancel = vi.fn()

      const inst = mount(DeleteMessageDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          senderName: 'Alice',
          body: 'delete me',
          error: 'このメッセージは更新されました。最新の内容を確認してから、もう一度削除してください。',
          versionConflict: true,
          onconfirm,
          oncancel,
        },
      })
      flushSync()
      await tick()

      const dialog = host.querySelector('dialog')
      expect(dialog).not.toBeNull()
      expect(dialog!.textContent).toContain('取り消せません')
      expect(dialog!.textContent).toContain('delete me')
      expect(dialog!.textContent).toContain('最新の内容で削除')
      expect(dialog!.querySelector('[role="alert"]')?.textContent).toContain('更新されました')

      // First focusable control inside the dialog is キャンセル (so Dialog.focusDialogOnOpen focuses Cancel by default)
      const dialogButtons = Array.from(dialog!.querySelectorAll('button')).map(b => b.textContent?.trim())
      expect(dialogButtons).toEqual(['キャンセル', '最新の内容で削除'])
      unmount(inst)
    })
  })

  it('hides all Edit/Delete controls and ignores E/Delete keys across Timeline, Topic, and ReplyPanel when messageWritesEnabled is false', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const net = fakeNetwork()
      const editApi = vi.fn()
      const deleteApi = vi.fn()

      const rootMsg = { ...record(1, 'a'), id: 'root-1', sender: 'me', body: 'root msg' }
      const replyMsg = { ...record(2, 'a'), id: 'reply-1', sender: 'me', body: 'reply msg', reply_to: 'root-1', reply_root_id: 'root-1' }
      const topicMsg = { ...record(3, 'a'), id: 'topic-1', sender: 'me', body: 'topic msg', topic_id: 't1' }

      net.timelines.a = ok({
        authors: { identities: [] },
        as_of_seq: 3,
        observed_seq: 3,
        has_more: false,
        history_generation: HISTORY_GENERATION,
        items: [
          { kind: 'message', message: rootMsg },
          { kind: 'topic', topic: topicSummaryItem('t1', 'Topic A', topicMsg, { messageCount: 1 }) },
        ],
      })
      net.topicSummaries['a:t1'] = ok({
        as_of_seq: 3,
        observed_seq: 3,
        history_generation: HISTORY_GENERATION,
        topic: topicSummaryItem('t1', 'Topic A', topicMsg, { messageCount: 1 }),
      })
      net.topicMessages['a:t1'] = ok({
        as_of_seq: 3,
        observed_seq: 3,
        has_more: false,
        history_generation: HISTORY_GENERATION,
        messages: [topicMsg],
      })

      const rawSession = createSession({
        ...net.options('me'),
        selfId: 'me',
        organizationId: 'org-1',
        onEnded: () => {},
        messageWritesEnabled: false,
        editMessageApi: editApi,
        deleteMessageApi: deleteApi,
        repliesApi: {
          listReplyChain: async () => ok({
            as_of_seq: 3,
            observed_seq: 3,
            has_more: false,
            root_id: 'root-1',
            chain_version: 2,
            history_generation: HISTORY_GENERATION,
            messages: [rootMsg, replyMsg],
          }),
        },
      })

      const replyAdapters = new Map<string, RepliesAdapter>()
      const session = {
        ...createTopicWorkspaceSession(rawSession),
        searchAnchor: searchAnchorAdapter(rawSession.searchAnchor),
        replies(channelId: string) {
          let a = replyAdapters.get(channelId)
          if (!a) {
            a = repliesAdapter(rawSession.replies, channelId, rawSession.replyCounts, rawSession.moveChain)
            replyAdapters.set(channelId, a)
          }
          return a
        },
        messageEdit: messageEditAdapter(rawSession.messageEdit),
        messageDelete: messageDeleteAdapter(rawSession.messageDelete),
      }
      net.socket.onReady()
      net.lists[0].resolve(ok({ channels: [channel('a', 'General')], history_generation: HISTORY_GENERATION }))
      await settle()
      const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/a', () => 1280)

      const inst = mount(Workspace, {
        target: host as unknown as HTMLElement,
        props: {
          session,
          organization: topicWorkspaceOrganization(),
          selectedOrganizationId: 'org-1',
          navigation,
        },
      })
      flushSync()
      await settle()
      net.subscribed('a', 3)
      await settle()
      flushSync()

      // Main Timeline: no 編集 / 削除 buttons, E and Delete keys do nothing
      expect(buttonsByText(host, '編集')).toHaveLength(0)
      expect(buttonsByText(host, '削除')).toHaveLength(0)

      const rows = queryAll(host, '#main-content .ui-message-row')
      expect(rows).toHaveLength(1)
      rows[0].dispatchEvent(new MiniDomEvent('keydown', { key: 'e', bubbles: true }))
      rows[0].dispatchEvent(new MiniDomEvent('keydown', { key: 'Delete', bubbles: true }))
      flushSync()
      expect(host.querySelector('textarea[name="edit-body"]')).toBeNull()
      expect(host.querySelector('dialog')).toBeNull()

      // Open ReplyPanel
      navigation.navigate({ type: 'reply', messageId: 'root-1' })
      flushSync()
      await settle()
      expect(buttonsByText(host, '編集')).toHaveLength(0)
      expect(buttonsByText(host, '削除')).toHaveLength(0)

      // Open TopicView
      navigation.navigate({ type: 'topic', topicId: 't1', phone: false })
      flushSync()
      await settle()
      expect(buttonsByText(host, '編集')).toHaveLength(0)
      expect(buttonsByText(host, '削除')).toHaveLength(0)

      expect(editApi).not.toHaveBeenCalled()
      expect(deleteApi).not.toHaveBeenCalled()

      unmount(inst)
      rawSession.close()
    })
  })

  it('shows deleted root placeholder and recovers ReplyPanel anchor across partly loaded, loaded, and none-live chains while keeping typed draft', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const net = fakeNetwork()
      const deletedRoot = { ...record(1, 'a'), id: 'root-del', sender: 'me', deleted: true, body: undefined, mentions: undefined }
      const reply1 = { ...record(2, 'a'), id: 'r1', sender: 'other', body: 'first reply', reply_to: 'root-del', reply_root_id: 'root-del' }
      const reply2 = { ...record(3, 'a'), id: 'r2', sender: 'other', body: 'newest reply', reply_to: 'r1', reply_root_id: 'root-del' }

      net.timelines.a = ok({
        authors: { identities: [] },
        as_of_seq: 3,
        observed_seq: 3,
        has_more: false,
        history_generation: HISTORY_GENERATION,
        items: [{ kind: 'message', message: reply1 }],
      })

      let chainCall = 0
      let resolvePage2!: (r: Result<ReplyChainPage>) => void
      const page2Promise = new Promise<Result<ReplyChainPage>>(r => { resolvePage2 = r })
      const rawSession = createSession({
        ...net.options('me'),
        selfId: 'me',
        organizationId: 'org-1',
        onEnded: () => {},
        repliesApi: {
          listReplyChain: async (_ch, _anchor, query) => {
            if (query?.limit === 1) {
              return ok({
                as_of_seq: 3,
                observed_seq: 3,
                has_more: true,
                root_id: 'root-del',
                chain_version: 3,
                history_generation: HISTORY_GENERATION,
                messages: [deletedRoot],
              })
            }
            chainCall += 1
            if (chainCall === 1) {
              // Partly loaded tail (has_more: true) — must NOT guess r1; must drain to latest page!
              return ok({
                as_of_seq: 3,
                observed_seq: 3,
                has_more: true,
                root_id: 'root-del',
                chain_version: 3,
                history_generation: HISTORY_GENERATION,
                messages: [deletedRoot, reply1],
              })
            }
            return page2Promise
          },
        },
      })

      const replyAdapters = new Map<string, RepliesAdapter>()
      const session = {
        ...createTopicWorkspaceSession(rawSession),
        searchAnchor: searchAnchorAdapter(rawSession.searchAnchor),
        replies(channelId: string) {
          let a = replyAdapters.get(channelId)
          if (!a) {
            a = repliesAdapter(rawSession.replies, channelId, rawSession.replyCounts, rawSession.moveChain)
            replyAdapters.set(channelId, a)
          }
          return a
        },
      }
      net.socket.onReady()
      net.lists[0].resolve(ok({ channels: [channel('a', 'General')], history_generation: HISTORY_GENERATION }))
      await settle()
      const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/a', () => 1280)

      const inst = mount(Workspace, {
        target: host as unknown as HTMLElement,
        props: {
          session,
          organization: topicWorkspaceOrganization(),
          selectedOrganizationId: 'org-1',
          navigation,
        },
      })
      flushSync()
      await settle()
      net.subscribed('a', 3)
      await settle()
      flushSync()

      // Open panel on the deleted root; page 1 returns has_more: true and recovery starts page 2
      navigation.navigate({ type: 'reply', messageId: 'root-del' })
      flushSync()
      await settle()
      flushSync()
      expect(chainCall).toBeGreaterThanOrEqual(2)

      // Type the draft BEFORE recovery page 2 resolves to prove recovery preserves typed text
      const replyComposer = queryAll(host, 'textarea').find(el => el.getAttribute('placeholder') === '返信を入力') as unknown as {
        value: string
        dispatchEvent: (e: unknown) => void
      }
      expect(replyComposer).toBeDefined()
      replyComposer.value = 'recovered reply body'
      replyComposer.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
      flushSync()
      expect(replyComposer.value).toBe('recovered reply body')

      // Now resolve recovery page 2
      resolvePage2(ok({
        as_of_seq: 3,
        observed_seq: 3,
        has_more: false,
        root_id: 'root-del',
        chain_version: 3,
        history_generation: HISTORY_GENERATION,
        messages: [reply2],
      }))
      await settle()
      flushSync()
      await settle()

      // Deleted root placeholder is shown, recovery finished, and typed draft survived intact
      expect(host.textContent).toContain('このメッセージは削除されました')
      expect(host.textContent).toContain('newest reply')
      expect(replyComposer.value).toBe('recovered reply body')

      replyComposer.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true }))
      flushSync()
      await settle()
      expect(net.sends).toHaveLength(1)
      expect(net.sends[0].body).toMatchObject({ body: 'recovered reply body', reply_to: 'r2' })

      unmount(inst)
      rawSession.close()
    })
  })

  it('DeleteMessageDialog hides deleted body when alreadyDeleted and keeps Cancel/Esc working while busy', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const onconfirm = vi.fn()
      const oncancel = vi.fn()

      const inst = mount(DeleteMessageDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          busy: true,
          senderName: 'Alice',
          body: 'secret body',
          onconfirm,
          oncancel,
        },
      })
      flushSync()
      await tick()

      // While busy, Cancel button and Escape still exit
      const dialog = host.querySelector('dialog')!
      const cancelBtn = buttonsByText(dialog, 'キャンセル')[0] as unknown as { disabled: boolean; click(): void }
      expect(cancelBtn.disabled).toBe(false)
      dialog.dispatchEvent(new MiniDomEvent('keydown', { key: 'Escape', bubbles: true }))
      expect(oncancel).toHaveBeenCalledTimes(1)
      unmount(inst)

      // When alreadyDeleted is true, neither body nor senderName is rendered anywhere in the dialog
      const inst2 = mount(DeleteMessageDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          alreadyDeleted: true,
          senderName: 'Alice',
          body: 'secret body',
          error: 'このメッセージはすでに削除されています。',
          onconfirm,
          oncancel,
        },
      })
      flushSync()
      await tick()
      expect(host.textContent).not.toContain('secret body')
      expect(host.textContent).not.toContain('Alice')
      expect(host.querySelector('blockquote')).toBeNull()
      unmount(inst2)
    })
  })

  it('mounts only one editor in the invoking view and keeps typed draft copyable when deleted during editing', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const net = fakeNetwork()
      const rootMsg = { ...record(1, 'a'), id: 'root-1', sender: 'me', body: 'original root' }
      const reply1 = { ...record(2, 'a'), id: 'r1', sender: 'other', body: 'child reply', reply_to: 'root-1', reply_root_id: 'root-1' }

      net.timelines.a = ok({
        authors: { identities: [] },
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        history_generation: HISTORY_GENERATION,
        items: [{ kind: 'message', message: rootMsg }],
      })

      const rawSession = createSession({
        ...net.options('me'),
        selfId: 'me',
        organizationId: 'org-1',
        onEnded: () => {},
        messageWritesEnabled: true,
        repliesApi: {
          listReplyChain: async () => ok({
            as_of_seq: 2,
            observed_seq: 2,
            has_more: false,
            root_id: 'root-1',
            chain_version: 2,
            history_generation: HISTORY_GENERATION,
            messages: [rootMsg, reply1],
          }),
        },
      })
      const replyAdapters = new Map<string, RepliesAdapter>()
      const session = {
        ...createTopicWorkspaceSession(rawSession),
        searchAnchor: searchAnchorAdapter(rawSession.searchAnchor),
        replies(channelId: string) {
          let a = replyAdapters.get(channelId)
          if (!a) {
            a = repliesAdapter(rawSession.replies, channelId, rawSession.replyCounts, rawSession.moveChain)
            replyAdapters.set(channelId, a)
          }
          return a
        },
        messageEdit: messageEditAdapter(rawSession.messageEdit),
        messageDelete: messageDeleteAdapter(rawSession.messageDelete),
      }
      net.socket.onReady()
      net.lists[0].resolve(ok({ channels: [channel('a', 'General')], history_generation: HISTORY_GENERATION }))
      await settle()
      const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/a', () => 1280)

      const inst = mount(Workspace, {
        target: host as unknown as HTMLElement,
        props: {
          session,
          organization: topicWorkspaceOrganization(),
          selectedOrganizationId: 'org-1',
          navigation,
        },
      })
      flushSync()
      await settle()
      net.subscribed('a', 2)
      await settle()

      // Open ReplyPanel on root-1 so root-1 is visible in BOTH Timeline and ReplyPanel
      navigation.navigate({ type: 'reply', messageId: 'root-1' })
      flushSync()
      await settle()
      flushSync()

      // Start editing root-1 from the ReplyPanel
      rawSession.messageEdit.start('a', rootMsg, 'reply')
      flushSync()
      const editTextareas = queryAll(host, 'textarea').filter(el => el.getAttribute('name') === 'edit-body')
      expect(editTextareas).toHaveLength(1)

      // Type draft, then delete root-1 live -> draft stays visible & copyable in detached edit form
      rawSession.messageEdit.setDraft('my precious draft')
      flushSync()
      net.event({
        type: 'message',
        kind: 'delete',
        seq: 3,
        message: { ...rootMsg, version: 3, deleted: true, body: undefined, mentions: undefined },
      })
      await settle()
      flushSync()

      const afterDeleteEdit = queryAll(host, 'textarea').filter(el => el.getAttribute('name') === 'edit-body') as unknown as Array<{ value: string }>
      expect(afterDeleteEdit).toHaveLength(1)
      expect(afterDeleteEdit[0].value).toBe('my precious draft')
      expect(host.textContent).toContain('このメッセージは削除されました')

      unmount(inst)
      rawSession.close()
    })
  })

  it('purges deleted sole Reply body in ReplyPanel and keeps Search-opened Reply chain open with retargeted send', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const net = fakeNetwork()
      const rootMsg = { ...record(1, 'a'), id: 'root-1', sender: 'other', body: 'live root' }
      const soleReply = { ...record(2, 'a'), id: 'r1', sender: 'me', body: 'sole reply body', reply_to: 'root-1', reply_root_id: 'root-1' }

      net.timelines.a = ok({
        authors: { identities: [] },
        as_of_seq: 2,
        observed_seq: 2,
        has_more: false,
        history_generation: HISTORY_GENERATION,
        items: [{ kind: 'message', message: rootMsg }],
      })

      const rawSession = createSession({
        ...net.options('me'),
        selfId: 'me',
        organizationId: 'org-1',
        onEnded: () => {},
        repliesApi: {
          listReplyChain: async () => ok({
            as_of_seq: 2,
            observed_seq: 2,
            has_more: false,
            root_id: 'root-1',
            chain_version: 2,
            history_generation: HISTORY_GENERATION,
            messages: [rootMsg, soleReply],
          }),
        },
      })
      const replyAdapters = new Map<string, RepliesAdapter>()
      const session = {
        ...createTopicWorkspaceSession(rawSession),
        searchAnchor: searchAnchorAdapter(rawSession.searchAnchor),
        replies(channelId: string) {
          let a = replyAdapters.get(channelId)
          if (!a) {
            a = repliesAdapter(rawSession.replies, channelId, rawSession.replyCounts, rawSession.moveChain)
            replyAdapters.set(channelId, a)
          }
          return a
        },
      }
      net.socket.onReady()
      net.lists[0].resolve(ok({ channels: [channel('a', 'General')], history_generation: HISTORY_GENERATION }))
      await settle()
      const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/a', () => 1280)

      const inst = mount(Workspace, {
        target: host as unknown as HTMLElement,
        props: {
          session,
          organization: topicWorkspaceOrganization(),
          selectedOrganizationId: 'org-1',
          navigation,
        },
      })
      flushSync()
      await settle()
      net.subscribed('a', 2)
      await settle()

      // Open r1 via Search target
      navigation.openSearchResult('org-1', {
        channelId: 'a',
        topicId: null,
        replyRootId: 'root-1',
        messageId: 'r1',
        createdSeq: 2,
      })
      flushSync()
      await settle()
      flushSync()
      expect(host.textContent).toContain('sole reply body')

      // Delete r1 live -> body is completely gone, panel does NOT become unavailable, Composer retargets to root-1
      net.event({
        type: 'message',
        kind: 'delete',
        seq: 3,
        message: { ...soleReply, version: 3, deleted: true, body: undefined, mentions: undefined },
      })
      await settle()
      flushSync()

      expect(host.textContent).not.toContain('sole reply body')
      expect(host.textContent).not.toContain('このメッセージは表示できません')
      expect(rawSession.replies.sendTarget('a', 'r1').sendTargetId).toBe('root-1')

      unmount(inst)
      rawSession.close()
    })
  })

  it('registers E and Delete in the shared keymap and shortcut list only when messageWritesEnabled is true', () => {
    const offIds = getShortcutGroups('other', { messageWritesEnabled: false }).flatMap(g => g.items.map(i => i.id))
    expect(offIds).not.toContain('message-edit')
    expect(offIds).not.toContain('message-delete')
    expect(matchMessageRowShortcut({ key: 'e' }, { messageWritesEnabled: false })).toBeNull()
    expect(matchMessageRowShortcut({ key: 'Delete' }, { messageWritesEnabled: false })).toBeNull()

    const onIds = getShortcutGroups('other', { messageWritesEnabled: true }).flatMap(g => g.items.map(i => i.id))
    expect(onIds).toContain('message-edit')
    expect(onIds).toContain('message-delete')
    expect(matchMessageRowShortcut({ key: 'e' }, { messageWritesEnabled: true })).toBe('message-edit')
    expect(matchMessageRowShortcut({ key: 'Delete' }, { messageWritesEnabled: true })).toBe('message-delete')
  })

  it('clears the message formatting cache when sync observes a deleted Message', async () => {
    const net = fakeNetwork()
    const msg = { ...record(1, 'a'), id: 'm1', sender: 'me', body: 'cached secret text' }
    const before = tokenizeMessageBody('cached secret text', [])
    expect(tokenizeMessageBody('cached secret text', [])).toBe(before)

    const rawSession = createSession({
      ...net.options('me'),
      selfId: 'me',
      organizationId: 'org-1',
      onEnded: () => {},
    })
    net.socket.onReady()
    net.lists[0].resolve(ok({ channels: [channel('a', 'General')], history_generation: HISTORY_GENERATION }))
    await settle()
    await rawSession.sync.watch('a')
    await settle()
    net.subscribed('a', 1)
    await settle()

    net.event({
      type: 'message',
      kind: 'delete',
      seq: 2,
      message: { ...msg, version: 2, deleted: true, body: undefined, mentions: undefined },
    })
    await settle()

    // Cache was cleared on deletion, so tokenizing the same string produces a fresh array reference
    const after = tokenizeMessageBody('cached secret text', [])
    expect(after).not.toBe(before)

    // Newly learned Delete clears the whole formatting cache (including older versions), while replaying an already-known tombstone does not
    const unrelated = tokenizeMessageBody('unrelated live body', [])
    const heldLive = { ...record(3, 'a'), id: 'm3', sender: 'me', body: 'held secret body', version: 3 }
    net.event({ type: 'message', kind: 'create', seq: 3, message: heldLive })
    await settle()
    const heldBefore = tokenizeMessageBody('held secret body', [])
    net.event({
      type: 'message',
      kind: 'delete',
      seq: 4,
      message: { ...heldLive, version: 4, deleted: true, body: undefined, mentions: undefined },
    })
    await settle()
    expect(tokenizeMessageBody('held secret body', [])).not.toBe(heldBefore)
    const unrelatedAfter = tokenizeMessageBody('unrelated live body', [])
    expect(unrelatedAfter).not.toBe(unrelated)

    // Receiving the already-known tombstone again via settleHistory must not clear unrelated live cache entries
    await rawSession.sync.settleHistory('a', [{ ...heldLive, version: 4, deleted: true, body: undefined, mentions: undefined }])
    expect(tokenizeMessageBody('unrelated live body', [])).toBe(unrelatedAfter)
    rawSession.close()
  })

  it('clears the formatting cache on deletion first learned through a Reaction ACK or replay', async () => {
    for (const source of ['ack', 'replay'] as const) {
      const net = fakeNetwork()
      const message = {
        ...record(1, 'a'), body: 'cached before Reaction tombstone',
        reactions_version: 1, reactions: [{ emoji: '👍', count: 1 }], my_reactions: [],
      } satisfies Message
      net.pages.a = ok({
        as_of_seq: 1, observed_seq: 1, has_more: false,
        history_generation: HISTORY_GENERATION, messages: [message],
      })
      const session = createSession({
        ...net.options('me'), selfId: 'me', organizationId: 'org-1', onEnded: () => {},
      })
      try {
        net.socket.onReady()
        net.lists[0].resolve(ok({ channels: [channel('a')], history_generation: HISTORY_GENERATION }))
        await session.sync.watch('a')
        await settle()
        const cached = tokenizeMessageBody(message.body, message.mentions)
        const reaction = {
          history_generation: HISTORY_GENERATION, message_id: message.id,
          operation_id: 'reaction-op', emoji: '👍', present: true, reactions_version: 2, deleted: true,
        } as const
        if (source === 'ack') {
          net.subscribed('a', 1)
          await settle()
          await session.sync.applyReactionAck('a', {
            ...reaction, member_id: 'me', observed_seq: 3, operation_event_seq: 2, reactions: [], my_reactions: [],
          }, session.sync.historyIssue()!, session.sync.get().channels.a.subscription!.id)
        } else {
          net.event({
            ...reaction, type: 'message', kind: 'reaction', seq: 2, channel_id: 'a',
            actor_member_id: '00000000-0000-4000-8000-000000000002',
          })
          net.subscribed('a', 2)
          await settle()
        }
        expect(session.sync.messageKnownDeleted('a', message.id), source).toBe(true)
        expect(session.sync.get().channels.a.messages.find(m => m.id === message.id), source)
          .toMatchObject({ body: message.body, deleted: false })
        const recached = tokenizeMessageBody(message.body, message.mentions)
        expect.soft(recached, source).not.toBe(cached)
        expect(tokenizeMessageBody(message.body, message.mentions), source).toBe(recached)

        const unrelated = tokenizeMessageBody('unrelated after Reaction tombstone', [])
        await session.sync.settleHistory('a', [{ ...record(1, 'a'), version: 3, deleted: true, body: undefined, mentions: undefined }])
        const removed = session.sync.get().channels.a.messages.find(m => m.id === message.id)
        expect(removed?.deleted, source).toBe(true)
        expect(removed?.body, source).toBeUndefined()
        expect.soft(tokenizeMessageBody(message.body, message.mentions), source).not.toBe(recached)
        expect.soft(tokenizeMessageBody('unrelated after Reaction tombstone', []), source).not.toBe(unrelated)
      } finally {
        session.close()
      }
    }
  })

  it('drops a pre-revocation conflict GET across Channel revoke and regrant before settleHistory', async () => {
    const net = fakeNetwork()
    const initial = { ...record(1, 'a'), id: 'm1', sender: 'me', body: 'initial v1', version: 1 }
    const preRevokeStale = { ...initial, version: 2, body: 'pre-revoke secret v2' }
    net.timelines.a = ok({
      authors: { identities: [] },
      as_of_seq: 0,
      observed_seq: 0,
      has_more: false,
      history_generation: HISTORY_GENERATION,
      items: [],
    })
    let resolveConflictRead!: (r: Result<MessagePage>) => void
    let listCalls = 0

    const netOpts = net.options('me')
    const baseApi = netOpts.sync!.api!
    const rawSession = createSession({
      ...netOpts,
      selfId: 'me',
      organizationId: 'org-1',
      messageWritesEnabled: true,
      onEnded: () => {},
      sync: {
        ...netOpts.sync,
        api: {
          ...baseApi,
          listMessages: async (ch, query) => {
            listCalls++
            if (query?.limit === 1 && query.after_seq === 0) {
              return new Promise<Result<MessagePage>>(r => { resolveConflictRead = r })
            }
            return ok({ messages: [initial], has_more: false, as_of_seq: 1, observed_seq: 1, history_generation: HISTORY_GENERATION })
          },
        },
      },
      editMessageApi: async () => ({ ok: false, kind: 'http', status: 409, error: 'version_conflict' }),
    })

    net.socket.onReady()
    net.lists[0].resolve(ok({ channels: [channel('a', 'General')], history_generation: HISTORY_GENERATION }))
    await settle()
    await rawSession.sync.watch('a')
    await settle()
    net.subscribed('a', 1)
    await settle()

    rawSession.messageEdit.start('a', initial, 'timeline')
    rawSession.messageEdit.setDraft('my edit')
    const savePromise = rawSession.messageEdit.save()
    await vi.waitFor(() => expect(listCalls).toBe(1))

    // Revoke then regrant while the conflict GET is still in flight
    net.event({ type: 'channel_access_revoked', channel_id: 'a' })
    await settle()
    net.event({ type: 'channel_access_gained', channel_id: 'a' })
    await settle()

    const settledInputs: string[] = []
    const unsub = rawSession.sync.onInput(input => {
      if (input.type === 'settle_history' && input.channel === 'a') {
        for (const m of input.messages) {
          if (m.body) settledInputs.push(m.body)
        }
      }
    })

    // Now the pre-revocation conflict GET resolves with stale v2: it must NOT reach settleHistory
    resolveConflictRead(ok({ messages: [preRevokeStale], has_more: false, as_of_seq: 2, observed_seq: 2, history_generation: HISTORY_GENERATION }))
    expect(await savePromise).toBe(false)
    await settle()

    unsub()
    expect(settledInputs).not.toContain('pre-revoke secret v2')
    rawSession.close()
  })
})
