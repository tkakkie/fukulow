import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { ReactionEmoji } from './api'
import { reactionEmoji } from './reaction-emoji'
import type { DisplayReaction } from './reactions'
import { MiniDomEvent, withMiniDom, type MiniDocument, type MiniDomOptions } from './svelte-dom-test-helpers'
import MessageRow from './ui/MessageRow.svelte'
import ReactionPickerDialog from './ui/ReactionPickerDialog.svelte'
import ReactorListDialog from './ui/ReactorListDialog.svelte'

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
})
