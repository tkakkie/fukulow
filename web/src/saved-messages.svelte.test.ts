import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import type { Message, SavedMessage } from './api'
import {
  formatClearedUnavailableNotice,
  formatUnavailableCountNotice,
  SAVED_EMPTY_MESSAGE,
  type SavedMessagesState,
} from './saved-messages'
import SavedMessagesView from './SavedMessagesView.svelte'
import { buttonsByText, installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'
import MessageRow from './ui/MessageRow.svelte'

const dom = installMiniDom()

function makeMessage(id: string, body = `msg-${id}`): Message {
  return {
    id,
    channel_id: 'ch-1',
    client_message_id: `cm-${id}`,
    history_generation: '00000000-0000-4000-8000-000000000515',
    sender: 'u-1',
    body,
    created_at: '2026-12-11T00:00:00Z',
    created_seq: 1,
    version: 1,
    topic_id: null,
    reply_root_id: null,
    reply_to: null,
    deleted: false,
    mentions: [],
    reactions: [],
  }
}

function makeSavedItem(id: string, body = `msg-${id}`): SavedMessage {
  return {
    saved_at: '2026-12-11T01:00:00Z',
    channel_kind: 'channel',
    message: makeMessage(id, body),
  }
}

function makeState(overrides: Partial<SavedMessagesState> = {}): SavedMessagesState {
  return {
    organizationId: 'org-1',
    open: true,
    idsLoaded: true,
    savedIds: new Set<string>(),
    unavailableCount: 0,
    status: 'ready',
    items: [],
    nextCursor: null,
    loadError: null,
    loadMoreError: null,
    pendingIds: new Set<string>(),
    actionError: null,
    clearingUnavailable: false,
    clearUnavailableNotice: null,
    clearUnavailableError: null,
    ...overrides,
  }
}

async function flushTicks() {
  flushSync()
  await Promise.resolve()
  await Promise.resolve()
}

describe('MessageRow saved action and S shortcut', () => {
  it('renders 保存 / 保存を解除 with aria-pressed and handles S key on row target only', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const ontogglesave = vi.fn()

    const instance = mount(MessageRow, {
      target: host as unknown as Element,
      props: {
        body: 'hello',
        bodyId: 'b1',
        focusable: true,
        rovingTabindex: 0,
        saved: false,
        ontogglesave,
      },
    })
    flushSync()

    const saveBtn = buttonsByText(host, '保存')[0]
    expect(saveBtn).toBeTruthy()
    expect(saveBtn.getAttribute('aria-pressed')).toBe('false')

    saveBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    expect(ontogglesave).toHaveBeenCalledTimes(1)

    const article = host.querySelector('article')!
    // S on row triggers ontogglesave
    article.dispatchEvent(new MiniDomEvent('keydown', { key: 's', bubbles: true }))
    expect(ontogglesave).toHaveBeenCalledTimes(2)

    // S while IME composing is ignored
    article.dispatchEvent(new MiniDomEvent('keydown', { key: 's', isComposing: true, bubbles: true }))
    expect(ontogglesave).toHaveBeenCalledTimes(2)

    // S on child button inside row is ignored
    saveBtn.dispatchEvent(new MiniDomEvent('keydown', { key: 's', bubbles: true }))
    expect(ontogglesave).toHaveBeenCalledTimes(2)

    await unmount(instance)

    // Saved state renders 保存を解除 with aria-pressed="true"
    const host2 = dom.doc.createElement('div')
    dom.doc.body.appendChild(host2)
    const instance2 = mount(MessageRow, {
      target: host2 as unknown as Element,
      props: {
        body: 'hello',
        bodyId: 'b2',
        focusable: true,
        rovingTabindex: 0,
        saved: true,
        ontogglesave,
      },
    })
    flushSync()
    const unsaveBtn = buttonsByText(host2, '保存を解除')[0]
    expect(unsaveBtn).toBeTruthy()
    expect(unsaveBtn.getAttribute('aria-pressed')).toBe('true')
    await unmount(instance2)
  })
})

describe('SavedMessagesView copy and focus', () => {
  it('renders empty state copy and unavailable notice + confirmation dialog', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const onclearunavailable = vi.fn()

    const instance = mount(SavedMessagesView, {
      target: host as unknown as Element,
      props: {
        savedState: makeState({
          items: [],
          unavailableCount: 3,
          clearUnavailableNotice: formatClearedUnavailableNotice(3),
        }),
        resolveContext: () => '# general',
        resolveSender: () => '田中 美咲',
        onopenitem: vi.fn(),
        onunsave: vi.fn(),
        onloadmore: vi.fn(),
        onretry: vi.fn(),
        onclearunavailable,
      },
    })
    flushSync()

    expect(host.textContent).toContain(SAVED_EMPTY_MESSAGE)
    expect(host.textContent).toContain(formatUnavailableCountNotice(3))
    expect(host.textContent).toContain(formatClearedUnavailableNotice(3))

    const clearTrigger = buttonsByText(host, '表示できない保存をまとめて解除')[0]
    expect(clearTrigger).toBeTruthy()
    clearTrigger.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    flushSync()

    // Confirmation dialog opens before calling onclearunavailable
    expect(onclearunavailable).not.toHaveBeenCalled()
    const confirmBtn = buttonsByText(host, '解除する')[0]
    expect(confirmBtn).toBeTruthy()
    confirmBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    flushSync()
    expect(onclearunavailable).toHaveBeenCalledTimes(1)

    await unmount(instance)
  })

  it('supports roving ArrowDown/ArrowUp, Enter to open, and moves focus next -> previous -> heading on unsave', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const heading = dom.doc.createElement('h1')
    heading.setAttribute('tabindex', '-1')
    host.appendChild(heading)

    const items = [makeSavedItem('m-1', 'first'), makeSavedItem('m-2', 'second'), makeSavedItem('m-3', 'third')]
    const stateBox = $state({ current: makeState({ items, savedIds: new Set(['m-1', 'm-2', 'm-3']) }) })
    const onopenitem = vi.fn()
    const onunsave = vi.fn((_ch: string, id: string) => {
      stateBox.current = {
        ...stateBox.current,
        items: stateBox.current.items.filter(it => it.message.id !== id),
      }
    })

    const container = dom.doc.createElement('div')
    host.appendChild(container)
    const instance = mount(SavedMessagesView, {
      target: container as unknown as Element,
      props: {
        get savedState() { return stateBox.current },
        headingRef: heading as unknown as HTMLElement,
        resolveContext: () => '# general',
        resolveSender: () => '佐藤 健',
        onopenitem,
        onunsave,
        onloadmore: vi.fn(),
        onretry: vi.fn(),
        onclearunavailable: vi.fn(),
      },
    })
    flushSync()

    const articles = () => queryAll(container, 'article.saved-item')
    expect(articles()).toHaveLength(3)
    expect(articles()[0].getAttribute('tabindex')).toBe('0')
    expect(articles()[1].getAttribute('tabindex')).toBe('-1')

    // ArrowDown moves focus to second item, Enter opens it
    articles()[0].focus()
    articles()[0].dispatchEvent(new MiniDomEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    flushSync()
    expect(dom.doc.activeElement).toBe(articles()[1])

    articles()[1].dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(onopenitem).toHaveBeenCalledWith(items[1])

    // Unsave middle item (m-2) -> focus moves to next item (m-3)
    buttonsByText(container, '保存を解除')[1].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    await flushTicks()
    expect(articles()).toHaveLength(2)
    expect(dom.doc.activeElement).toBe(articles()[1]) // m-3

    // Unsave last remaining item at end (m-3) -> focus moves to previous item (m-1)
    buttonsByText(container, '保存を解除')[1].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    await flushTicks()
    expect(articles()).toHaveLength(1)
    expect(dom.doc.activeElement).toBe(articles()[0]) // m-1

    // Unsave final item (m-1) -> focus moves to heading
    buttonsByText(container, '保存を解除')[0].dispatchEvent(new MiniDomEvent('click', { bubbles: true }))
    await flushTicks()
    expect(articles()).toHaveLength(0)
    expect(dom.doc.activeElement).toBe(heading)

    await unmount(instance)
  })
})
