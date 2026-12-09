import { readFileSync } from 'node:fs'
import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { ReactionEmoji, ReactionRequest, ReactionResponse, Result } from './api'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import { dmsAdapter } from './dms.svelte'
import { reactionEmoji } from './reaction-emoji'
import { REACTION_SETTLE_MS, type DisplayReaction } from './reactions'
import { reactionsAdapter, reactorListAdapter } from './reactions.svelte'
import { createSession } from './session'
import { MiniDomEvent, withMiniDom, type MiniDocument, type MiniDomOptions } from './svelte-dom-test-helpers'
import {
  createTopicWorkspaceNavigation,
  createTopicWorkspaceSession,
  HISTORY_GENERATION,
  topicSummaryItem,
  topicWorkspaceOrganization,
} from './topic-workspace-test-helpers'
import MessageRow from './ui/MessageRow.svelte'
import ReactionPickerDialog from './ui/ReactionPickerDialog.svelte'
import ReactorListDialog from './ui/ReactorListDialog.svelte'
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

const withDom = <T>(fn: (doc: MiniDocument) => Promise<T>): Promise<T> => withMiniDom(fn, DOM_OPTIONS)

describe('Reaction UI components', () => {
  it('renders read-only chips with own highlight and opens reactor list when reactionWritesEnabled is false', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const onopenreactors = vi.fn()
      const ontogglereaction = vi.fn()
      const onopenreactionpicker = vi.fn()
      const reactions: DisplayReaction[] = [
        { emoji: '👍', count: 3, reactedByMe: true, pending: false },
        { emoji: '🎉', count: 1, reactedByMe: false, pending: false },
      ]

      const inst = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          body: 'hello',
          reactions,
          reactionWritesEnabled: false,
          focusable: true,
          rovingTabindex: 0,
          onopenreactors,
          ontogglereaction,
          onopenreactionpicker,
        },
      })
      flushSync()

      // No picker trigger and no toggle buttons when writes are disabled
      expect(host.querySelector('[aria-label="リアクションを追加"]')).toBeNull()
      expect(host.querySelector('[aria-pressed]')).toBeNull()

      const chips = Array.from(host.querySelectorAll('.ui-reaction-chip'))
      expect(chips).toHaveLength(2)
      expect(chips[0].getAttribute('aria-current')).toBe('true')
      expect(chips[0].getAttribute('aria-label')).toBe('いいね 3件（リアクション済み）、リアクションしたメンバーを表示')
      expect(chips[0].getAttribute('tabindex')).toBe('0')
      expect(chips[1].getAttribute('aria-current')).toBeNull()
      expect(chips[1].getAttribute('aria-label')).toBe('お祝い 1件、リアクションしたメンバーを表示')

      chips[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      flushSync()
      expect(onopenreactors).toHaveBeenCalledTimes(1)
      expect(onopenreactors.mock.calls[0][0]).toBe('👍')
      expect(ontogglereaction).not.toHaveBeenCalled()

      unmount(inst)
    })
  })

  it('renders nothing for ReactionBar when writes are disabled and a Message has no reactions', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const inst = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          body: 'no reactions',
          reactions: [],
          reactionWritesEnabled: false,
        },
      })
      flushSync()
      expect(host.querySelector('.ui-reaction-bar')).toBeNull()
      unmount(inst)
    })
  })

  it('renders toggle chips, reactor-list triggers, and picker trigger when reactionWritesEnabled is true', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const onopenreactors = vi.fn()
      const ontogglereaction = vi.fn()
      const onopenreactionpicker = vi.fn()

      const inst = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          body: 'hello',
          reactions: [{ emoji: '👍', count: 2, reactedByMe: true, pending: false }],
          reactionWritesEnabled: true,
          focusable: true,
          rovingTabindex: 0,
          onopenreactors,
          ontogglereaction,
          onopenreactionpicker,
        },
      })
      flushSync()

      const toggleBtn = host.querySelector('.ui-reaction-chip--toggle')
      expect(toggleBtn).not.toBeNull()
      expect(toggleBtn?.getAttribute('aria-pressed')).toBe('true')
      expect(toggleBtn?.getAttribute('aria-label')).toBe('いいね 2件、リアクションを取り消す')

      toggleBtn?.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(ontogglereaction).toHaveBeenCalledWith('👍')

      const membersBtn = host.querySelector('.ui-reaction-chip__members')
      expect(membersBtn?.getAttribute('aria-label')).toBe('いいねにリアクションしたメンバーを表示')
      membersBtn?.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(onopenreactors).toHaveBeenCalledTimes(1)
      expect(onopenreactors.mock.calls[0][0]).toBe('👍')

      const pickerBtn = host.querySelector('[aria-label="リアクションを追加"]')
      expect(pickerBtn).not.toBeNull()
      pickerBtn?.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(onopenreactionpicker).toHaveBeenCalledTimes(1)

      unmount(inst)
    })
  })

  it('renders ReactorListDialog with deactivated marker, pagination, and retryable error', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const onloadmore = vi.fn()
      const onretry = vi.fn()
      const onclose = vi.fn()

      const inst = mount(ReactorListDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          emoji: '👍' as ReactionEmoji,
          members: [
            { id: 'u1', name: '田中 美咲', deactivated: false },
            { id: 'u2', name: '佐藤 健', deactivated: true },
          ],
          hasMore: true,
          loading: false,
          error: null,
          retryable: false,
          onloadmore,
          onretry,
          onclose,
        },
      })
      flushSync()

      expect(host.textContent).toContain('👍 いいね のリアクション')
      const items = Array.from(host.querySelectorAll('.ui-reactor-list__item')).map(el => el.textContent)
      expect(items).toEqual(['田中 美咲', '佐藤 健（無効）'])

      const moreBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('さらに読み込む'))
      expect(moreBtn).toBeDefined()
      moreBtn?.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(onloadmore).toHaveBeenCalledTimes(1)
      unmount(inst)

      // Retryable error view
      const errInst = mount(ReactorListDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          emoji: '👍' as ReactionEmoji,
          members: [],
          hasMore: false,
          loading: false,
          error: 'リアクションしたメンバーを読み込めませんでした。通信状況を確認して、もう一度お試しください。',
          retryable: true,
          onretry,
          onclose,
        },
      })
      flushSync()
      const retryBtn = Array.from(host.querySelectorAll('button')).find(b => b.textContent?.includes('再試行'))
      expect(retryBtn).toBeDefined()
      retryBtn?.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(onretry).toHaveBeenCalledTimes(1)
      unmount(errInst)
    })
  })

  it('renders ReactionPickerDialog with the shared emoji catalog and enforces the 20-emoji limit', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const onselect = vi.fn()
      const onclose = vi.fn()

      // 19 distinct + 1 existing not reacted by me, test normal selection
      const inst = mount(ReactionPickerDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          currentReactions: [{ emoji: '👍', count: 1, reactedByMe: true, pending: false }],
          onselect,
          onclose,
        },
      })
      flushSync()

      const buttons = Array.from(host.querySelectorAll('.ui-reaction-picker__item'))
      expect(buttons).toHaveLength(reactionEmoji.length)
      expect(buttons[0].getAttribute('aria-pressed')).toBe('true')
      expect(buttons[1].getAttribute('aria-pressed')).toBe('false')

      buttons[1].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(onselect).toHaveBeenCalledWith(reactionEmoji[1].emoji)
      expect(onclose).toHaveBeenCalledTimes(1)
      unmount(inst)

      // At 20 distinct emoji: existing emoji remain enabled, non-existing emoji are disabled
      const twentyReactions: DisplayReaction[] = reactionEmoji.slice(0, 19).map(item => ({
        emoji: item.emoji,
        count: 1,
        reactedByMe: false,
        pending: false,
      }))
      twentyReactions.push({ emoji: '🧪' as ReactionEmoji, count: 1, reactedByMe: false, pending: false })

      const limitedInst = mount(ReactionPickerDialog, {
        target: host as unknown as HTMLElement,
        props: {
          open: true,
          currentReactions: twentyReactions,
          onselect: vi.fn(),
          onclose: vi.fn(),
        },
      })
      flushSync()

      expect(host.textContent).toContain('20種類までです')
      const limitedButtons = Array.from(host.querySelectorAll('.ui-reaction-picker__item'))
      expect(limitedButtons[0].disabled).toBe(false) // existing emoji can still be joined
      expect(limitedButtons[19].disabled).toBe(true) // 20th catalog emoji not in twentyReactions is disabled
      unmount(limitedInst)
    })
  })

  it('uses --border-input (not decorative --border) for interactive Reaction boundaries', () => {
    const barCss = readFileSync(new URL('./ui/ReactionBar.svelte', import.meta.url), 'utf8')
    const pickerCss = readFileSync(new URL('./ui/ReactionPickerDialog.svelte', import.meta.url), 'utf8')
    expect(barCss).toContain('border: 1px solid var(--border-input);')
    expect(barCss).not.toContain('border: 1px solid var(--border);')
    expect(pickerCss).toContain('border: 1px solid var(--border-input);')
    expect(pickerCss).not.toContain('border: 1px solid var(--border);')
  })

  it('separates add and remove eligibility in ReactionBar for deactivated or lapsed DM peers', async () => {
    await withDom(async (doc) => {
      const host = doc.createElement('div')
      doc.body.appendChild(host)
      const ontogglereaction = vi.fn()
      const onopenreactionpicker = vi.fn()

      const inst = mount(MessageRow, {
        target: host as unknown as HTMLElement,
        props: {
          bodyId: 'test-message',
          body: 'DM message',
          reactions: [
            { emoji: '👍', count: 1, reactedByMe: true, pending: false },
            { emoji: '🎉', count: 1, reactedByMe: false, pending: false },
          ],
          reactionWritesEnabled: true,
          reactionAddDisabled: true,
          reactionRemoveDisabled: false,
          ontogglereaction,
          onopenreactionpicker,
        },
      })
      flushSync()

      // Picker trigger is hidden when add is disabled
      expect(host.querySelector('[aria-label="リアクションを追加"]')).toBeNull()

      const toggles = Array.from(host.querySelectorAll('.ui-reaction-chip--toggle'))
      expect(toggles).toHaveLength(2)
      // Own reaction can still be removed
      expect(toggles[0].disabled).toBe(false)
      toggles[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(ontogglereaction).toHaveBeenCalledWith('👍')

      // Non-own reaction (which would be an add) is disabled
      expect(toggles[1].disabled).toBe(true)
      toggles[1].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
      expect(ontogglereaction).toHaveBeenCalledTimes(1)

      unmount(inst)
    })
  })

  it('allows removing own Reaction in a DM with a deactivated peer and resolves open picker against live Message state in Workspace', async () => {
    vi.useFakeTimers()
    const prevGetComputedStyle = globalThis.getComputedStyle
    ;(globalThis as unknown as { getComputedStyle: () => { overflowY: string } }).getComputedStyle = () => ({ overflowY: 'visible' })
    try {
      await withDom(async (doc) => {
        const ME_ID = '00000000-0000-4000-8000-000000000002'
        const CH_ID = '00000000-0000-4000-8000-000000000010'
        const MSG_CH_ID = '00000000-0000-4000-8000-000000000011'
        const OP_OTHER_ID = '00000000-0000-4000-8000-000000000202'
        const net = fakeNetwork()
        const dmMsg = {
          ...record(1, 'dm-1'),
          id: 'm-dm',
          sender: 'peer-1',
          body: 'DM hello',
          reactions_version: 2,
          reactions: [
            { emoji: '👍' as ReactionEmoji, count: 1 },
            { emoji: '🎉' as ReactionEmoji, count: 1 },
          ],
          my_reactions: ['👍' as ReactionEmoji],
        }
        const chMsg = {
          ...record(1, CH_ID),
          id: MSG_CH_ID,
          sender: 'other',
          body: 'Channel hello',
          reactions_version: 1,
          reactions: [] as Array<{ emoji: ReactionEmoji; count: number }>,
          my_reactions: [] as ReactionEmoji[],
        }
        net.pages['dm-1'] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 1, observed_seq: 2, messages: [dmMsg], has_more: false })
        net.timelines['dm-1'] = ok({
          authors: { identities: [] },
          history_generation: HISTORY_GENERATION,
          as_of_seq: 1,
          observed_seq: 2,
          has_more: false,
          items: [{ kind: 'message', message: dmMsg }],
        })
        net.pages[CH_ID] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 1, observed_seq: 1, messages: [chMsg], has_more: false })
        net.timelines[CH_ID] = ok({
          authors: { identities: [] },
          history_generation: HISTORY_GENERATION,
          as_of_seq: 1,
          observed_seq: 1,
          has_more: false,
          items: [{ kind: 'message', message: chMsg }],
        })

        const reactionsApi = vi.fn(async (_ch: string, _msgId: string, body: ReactionRequest): Promise<Result<ReactionResponse>> => ok({
          deleted: false,
          emoji: body.emoji,
          history_generation: HISTORY_GENERATION,
          member_id: body.member_id,
          message_id: _msgId,
          my_reactions: body.present ? [body.emoji] : [],
          observed_seq: 3,
          operation_event_seq: 3,
          operation_id: body.operation_id,
          present: body.present,
          reactions: body.present ? [{ emoji: body.emoji, count: 1 }] : [],
          reactions_version: 3,
        }))

        const rawSession = createSession({
          ...net.options(ME_ID),
          selfId: ME_ID,
          organizationId: 'org-1',
          initialChannelHint: () => 'dm-1',
          onEnded: () => {},
          reactionWritesEnabled: true,
          reactionsApi,
          dmsApi: {
            list: async () => ok({
              history_generation: HISTORY_GENERATION,
              next_cursor: null,
              dms: [{
                id: 'dm-1',
                kind: 'dm',
                history_generation: HISTORY_GENERATION,
                peer: { id: 'peer-1', name: '退会ユーザー', active: false },
                as_of_seq: 1,
                read_seq: 1,
                unread_count: 0,
                main_unread_count: 0,
                mention_unread_count: 0,
                capabilities: {
                  can_add_members: { allowed: false },
                  can_remove_members: { allowed: false },
                  can_manage_managers: { allowed: false },
                  can_leave: { allowed: false },
                  can_rename: { allowed: false },
                  can_archive: { allowed: false },
                },
              }],
            }),
            changes: async () => ok({
              caught_up: true,
              dms: [{ id: 'dm-1', kind: 'dm', peer: { id: 'peer-1', name: '退会ユーザー', active: false } }],
              next_cursor: '1',
            }),
            open: async () => ({ ok: false, kind: 'http', status: 409, error: 'dm_peer_deactivated' }),
          },
        })

        const sessionModel = {
          ...createTopicWorkspaceSession(rawSession),
          dms: dmsAdapter(rawSession.dms!),
          reactions: reactionsAdapter(rawSession.reactions),
          reactorList: reactorListAdapter(rawSession.reactorList),
        }

        net.socket.onReady()
        net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel(CH_ID, 'general')] }))
        await settle()
        net.socket.onEvent({ type: 'activity_ready' })
        rawSession.dms?.browse()
        await vi.advanceTimersByTimeAsync(1000)
        await settle()

        const { navigation } = createTopicWorkspaceNavigation('/o/org-1/c/dm-1', () => 1280)
        const host = doc.createElement('div')
        doc.body.appendChild(host)
        const inst = mount(Workspace, {
          target: host as unknown as Element,
          props: {
            navigation,
            session: sessionModel,
            organization: {
              ...topicWorkspaceOrganization(),
              member: { id: ME_ID, name: '自分', role: 'owner' as const },
            },
            selectedOrganizationId: 'org-1',
          },
        })
        flushSync()
        await settle()
        flushSync()
        await settle()
        net.subscribed('dm-1', 2)
        await settle()
        flushSync()

        // 1. Deactivated DM peer: picker trigger hidden, non-own chip disabled, own chip enabled and removes
        expect(host.querySelector('[aria-label="リアクションを追加"]')).toBeNull()
        const dmToggles = Array.from(host.querySelectorAll('.ui-reaction-chip--toggle'))
        expect(dmToggles).toHaveLength(2)
        expect(dmToggles[0].disabled).toBe(false) // 👍 own reaction -> removable
        expect(dmToggles[1].disabled).toBe(true) // 🎉 other's reaction -> add disabled

        dmToggles[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
        await settle()
        expect(reactionsApi).toHaveBeenCalledTimes(1)
        expect(reactionsApi.mock.calls[0][2]).toMatchObject({ emoji: '👍', present: false })

        // 2. Switch to ordinary channel, open picker, then live-update the Message with 👍 before selecting
        navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: CH_ID })
        flushSync()
        await settle()
        net.subscribed(CH_ID, 1)
        await settle()
        flushSync()

        const pickerTrigger = host.querySelector('[aria-label="リアクションを追加"]')
        expect(pickerTrigger).not.toBeNull()
        pickerTrigger!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        flushSync()

        const pickerButtonsBefore = Array.from(host.querySelectorAll('.ui-reaction-picker__item'))
        expect(pickerButtonsBefore[0].getAttribute('aria-pressed')).toBe('false')

        // Live event arrives while picker is open: me added 👍 from another Session
        net.socket.onEvent({
          type: 'message',
          kind: 'reaction',
          channel_id: CH_ID,
          history_generation: HISTORY_GENERATION,
          message_id: MSG_CH_ID,
          deleted: false,
          seq: 2,
          reactions_version: 2,
          reactions: [{ emoji: '👍', count: 1 }],
          actor_member_id: ME_ID,
          emoji: '👍',
          present: true,
          operation_id: OP_OTHER_ID,
        })
        await settle()
        flushSync()

        // Open picker reflects live Message state (👍 is now aria-pressed="true")
        const pickerButtonsAfter = Array.from(host.querySelectorAll('.ui-reaction-picker__item'))
        expect(pickerButtonsAfter[0].getAttribute('aria-pressed')).toBe('true')

        // Selecting 👍 now toggles against the LIVE state (present: false), NOT the stale open-time snapshot (present: true)
        pickerButtonsAfter[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        await vi.advanceTimersByTimeAsync(REACTION_SETTLE_MS)
        await settle()
        expect(reactionsApi).toHaveBeenCalledTimes(2)
        expect(reactionsApi.mock.calls[1][2]).toMatchObject({ emoji: '👍', present: false })

        unmount(inst)
        rawSession.close()
      })
    } finally {
      ;(globalThis as unknown as { getComputedStyle: typeof prevGetComputedStyle }).getComputedStyle = prevGetComputedStyle
      vi.useRealTimers()
    }
  })

  it('keeps ReactorListDialog and ReactionPickerDialog open across Channel list reloads with the same Channel id, and closes both on Channel switch or Organization unavailable (#1450)', async () => {
    const prevGetComputedStyle = globalThis.getComputedStyle
    ;(globalThis as unknown as { getComputedStyle: () => { overflowY: string } }).getComputedStyle = () => ({ overflowY: 'visible' })
    try {
      await withDom(async (doc) => {
        const ME_ID = '00000000-0000-4000-8000-000000000002'
        const CH_1 = '00000000-0000-4000-8000-000000000010'
        const CH_2 = '00000000-0000-4000-8000-000000000020'
        const MSG_1 = '00000000-0000-4000-8000-000000000011'
        const MSG_2 = '00000000-0000-4000-8000-000000000021'
        const net = fakeNetwork()

        const msg1 = {
          ...record(1, CH_1),
          id: MSG_1,
          sender: 'other',
          body: 'Channel 1 message',
          reactions_version: 1,
          reactions: [{ emoji: '👍' as ReactionEmoji, count: 1 }],
          my_reactions: ['👍' as ReactionEmoji],
        }
        const msg2 = {
          ...record(1, CH_2),
          id: MSG_2,
          sender: 'other',
          body: 'Channel 2 message',
          reactions_version: 1,
          reactions: [{ emoji: '👍' as ReactionEmoji, count: 1 }],
          my_reactions: ['👍' as ReactionEmoji],
        }
        for (const [chId, msg] of [[CH_1, msg1], [CH_2, msg2]] as const) {
          net.pages[chId] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 1, observed_seq: 1, messages: [msg], has_more: false })
          net.timelines[chId] = ok({
            authors: { identities: [] },
            history_generation: HISTORY_GENERATION,
            as_of_seq: 1,
            observed_seq: 1,
            has_more: false,
            items: [{ kind: 'message', message: msg }],
          })
        }

        const rawSession = createSession({
          ...net.options(ME_ID),
          selfId: ME_ID,
          organizationId: 'org-1',
          initialChannelHint: () => CH_1,
          onEnded: () => {},
          reactionWritesEnabled: true,
          reactorListApi: async () => ok({
            members: [{ id: 'u1', name: 'Alice', deactivated: false }],
            next_cursor: 'u1',
          }),
        })
        const sessionModel = {
          ...createTopicWorkspaceSession(rawSession),
          reactions: reactionsAdapter(rawSession.reactions),
          reactorList: reactorListAdapter(rawSession.reactorList),
        }

        net.socket.onReady()
        net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel(CH_1, 'general'), channel(CH_2, 'random')] }))
        await settle()

        const { navigation } = createTopicWorkspaceNavigation(`/o/org-1/c/${CH_1}`, () => 1280)
        const host = doc.createElement('div')
        doc.body.appendChild(host)
        const inst = mount(Workspace, {
          target: host as unknown as Element,
          props: {
            navigation,
            session: sessionModel,
            organization: {
              ...topicWorkspaceOrganization(),
              member: { id: ME_ID, name: '自分', role: 'owner' as const },
            },
            selectedOrganizationId: 'org-1',
          },
        })
        await settle()
        net.subscribed(CH_1, 1)
        await settle()

        const reactorDialog = () => host.querySelector('dialog[aria-label="👍 いいね のリアクション"]')
        const pickerDialog = () => host.querySelector('dialog[aria-label="リアクションを追加"]')
        const reloadChannelsSameIds = async () => {
          const prevChannelRef = rawSession.channels.get().channels.find(c => c.id === CH_1)
          const loadPromise = rawSession.channels.load()
          net.lists.at(-1)!.resolve(ok({
            history_generation: HISTORY_GENERATION,
            channels: [channel(CH_1, 'general'), channel(CH_2, 'random')],
          }))
          await loadPromise
          await settle()
          expect(rawSession.channels.get().channels.find(c => c.id === CH_1)).not.toBe(prevChannelRef)
        }

        // 1. Reactor dialog stays open across a Channel list reload that replaces the Channel object with the same id
        const membersBtn = host.querySelector('.ui-reaction-chip__members')
        expect(membersBtn).not.toBeNull()
        membersBtn!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        await settle()
        expect(reactorDialog()).not.toBeNull()
        expect(sessionModel.reactorList.state.open).toBe(true)

        await reloadChannelsSameIds()
        expect(reactorDialog()).not.toBeNull()
        expect(sessionModel.reactorList.state.open).toBe(true)

        // Switching to another Channel closes the Reactor dialog
        navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: CH_2 })
        await settle()
        net.subscribed(CH_2, 1)
        await settle()
        expect(reactorDialog()).toBeNull()
        expect(sessionModel.reactorList.state.open).toBe(false)

        // 2. Reaction picker stays open across a Channel list reload with the same id, and closes on Channel switch
        navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: CH_1 })
        await settle()
        const pickerTrigger = host.querySelector('[aria-label="リアクションを追加"]')
        expect(pickerTrigger).not.toBeNull()
        pickerTrigger!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        await settle()
        expect(pickerDialog()).not.toBeNull()

        await reloadChannelsSameIds()
        expect(pickerDialog()).not.toBeNull()

        navigation.navigate({ type: 'channel', organizationId: 'org-1', channelId: CH_2 })
        await settle()
        expect(pickerDialog()).toBeNull()

        // 3. Organization becoming unavailable closes both Reactor dialog and Reaction picker
        const membersBtnCh2 = host.querySelector('.ui-reaction-chip__members')
        expect(membersBtnCh2).not.toBeNull()
        membersBtnCh2!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        const pickerTriggerCh2 = host.querySelector('[aria-label="リアクションを追加"]')
        expect(pickerTriggerCh2).not.toBeNull()
        pickerTriggerCh2!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        await settle()
        expect(reactorDialog()).not.toBeNull()
        expect(pickerDialog()).not.toBeNull()

        await rawSession.sync.unavailable()
        await settle()
        expect(reactorDialog()).toBeNull()
        expect(sessionModel.reactorList.state.open).toBe(false)
        expect(pickerDialog()).toBeNull()

        unmount(inst)
        rawSession.close()
      })
    } finally {
      ;(globalThis as unknown as { getComputedStyle: typeof prevGetComputedStyle }).getComputedStyle = prevGetComputedStyle
    }
  })

  it('denial: closes an open Reaction picker on a Topic view and disables adding when channel_access_revoked arrives before channel_access_lost', async () => {
    const prevGetComputedStyle = globalThis.getComputedStyle
    ;(globalThis as unknown as { getComputedStyle: () => { overflowY: string } }).getComputedStyle = () => ({ overflowY: 'visible' })
    try {
      await withDom(async (doc) => {
        const ME_ID = '00000000-0000-4000-8000-000000000002'
        const CH_1 = '00000000-0000-4000-8000-000000000010'
        const TOPIC_1 = '00000000-0000-4000-8000-000000000099'
        const MSG_1 = '00000000-0000-4000-8000-000000000011'
        const net = fakeNetwork()

        const topicMsg = {
          ...record(1, CH_1),
          id: MSG_1,
          sender: 'other',
          body: 'Topic message',
          topic_id: TOPIC_1,
          reactions_version: 1,
          reactions: [{ emoji: '👍' as ReactionEmoji, count: 1 }],
          my_reactions: ['👍' as ReactionEmoji],
        }
        net.pages[CH_1] = ok({ history_generation: HISTORY_GENERATION, as_of_seq: 1, observed_seq: 1, messages: [topicMsg], has_more: false })
        net.timelines[CH_1] = ok({
          authors: { identities: [] },
          history_generation: HISTORY_GENERATION,
          as_of_seq: 1,
          observed_seq: 1,
          has_more: false,
          items: [{ kind: 'topic', topic: topicSummaryItem(TOPIC_1, '仕様相談', topicMsg) }],
        })
        net.topicMessages[`${CH_1}:${TOPIC_1}`] = ok({
          history_generation: HISTORY_GENERATION,
          as_of_seq: 1,
          observed_seq: 1,
          messages: [topicMsg],
          has_more: false,
        })
        net.topicSummaries[`${CH_1}:${TOPIC_1}`] = ok({
          history_generation: HISTORY_GENERATION,
          as_of_seq: 1,
          observed_seq: 1,
          topic: topicSummaryItem(TOPIC_1, '仕様相談', topicMsg),
        })

        const rawSession = createSession({
          ...net.options(ME_ID),
          selfId: ME_ID,
          organizationId: 'org-1',
          initialChannelHint: () => CH_1,
          onEnded: () => {},
          reactionWritesEnabled: true,
        })
        const sessionModel = {
          ...createTopicWorkspaceSession(rawSession),
          reactions: reactionsAdapter(rawSession.reactions),
          reactorList: reactorListAdapter(rawSession.reactorList),
        }

        net.socket.onReady()
        net.lists[0].resolve(ok({ history_generation: HISTORY_GENERATION, channels: [channel(CH_1, 'general')] }))
        await settle()

        const { navigation } = createTopicWorkspaceNavigation(`/o/org-1/c/${CH_1}/t/${TOPIC_1}`, () => 1280)
        const host = doc.createElement('div')
        doc.body.appendChild(host)
        const inst = mount(Workspace, {
          target: host as unknown as Element,
          props: {
            navigation,
            session: sessionModel,
            organization: {
              ...topicWorkspaceOrganization(),
              member: { id: ME_ID, name: '自分', role: 'owner' as const },
            },
            selectedOrganizationId: 'org-1',
          },
        })
        await settle()
        net.subscribed(CH_1, 1)
        await settle()

        const pickerDialog = () => host.querySelector('dialog[aria-label="リアクションを追加"]')
        const pickerTrigger = () => host.querySelector('[aria-label="リアクションを追加"]')
        expect(pickerTrigger()).not.toBeNull()
        pickerTrigger()!.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
        await settle()
        expect(pickerDialog()).not.toBeNull()

        net.socket.onEvent({ type: 'channel_access_revoked', channel_id: CH_1 })
        await settle()

        expect(pickerDialog()).toBeNull()
        expect(pickerTrigger()).toBeNull()

        unmount(inst)
        rawSession.close()
      })
    } finally {
      ;(globalThis as unknown as { getComputedStyle: typeof prevGetComputedStyle }).getComputedStyle = prevGetComputedStyle
    }
  })
})
