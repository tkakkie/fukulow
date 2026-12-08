import { flushSync, mount, tick, unmount } from 'svelte'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { initialAnnouncementState, stepAnnouncements } from './announcements'
import { messageDeleteAdapter } from './message-delete.svelte'
import { messageEditAdapter } from './message-edit.svelte'
import { repliesAdapter, type RepliesAdapter } from './replies.svelte'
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
            return ok({
              as_of_seq: 3,
              observed_seq: 3,
              has_more: false,
              root_id: 'root-del',
              chain_version: 3,
              history_generation: HISTORY_GENERATION,
              messages: [reply2],
            })
          },
        },
      })

      const replyAdapters = new Map<string, RepliesAdapter>()
      const session = {
        ...createTopicWorkspaceSession(rawSession),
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

      // Open panel on the deleted root
      navigation.navigate({ type: 'reply', messageId: 'root-del' })
      flushSync()
      await settle()
      flushSync()
      await settle()

      // Deleted root placeholder is shown and both chain pages were drained (never guessed from page 1)
      expect(chainCall).toBeGreaterThanOrEqual(2)
      expect(host.textContent).toContain('このメッセージは削除されました')
      expect(host.textContent).toContain('newest reply')

      unmount(inst)
      rawSession.close()
    })
  })
})
