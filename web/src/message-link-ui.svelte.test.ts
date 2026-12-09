import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { flushSync, mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { installMiniDom, MiniDomEvent, queryAll } from './svelte-dom-test-helpers'
import CopyLinkDialog from './ui/CopyLinkDialog.svelte'
import MessageBody from './ui/MessageBody.svelte'
import MessageRow from './ui/MessageRow.svelte'
import SearchAnchorStatus from './ui/SearchAnchorStatus.svelte'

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
    const state = $state({ highlighted: true, deletedPlaceholder: false, pendingStatus: undefined as 'sending' | undefined })

    const instance = mount(MessageRow, {
      target: host as unknown as Element,
      props: {
        body: 'テストメッセージ',
        bodyId: 'm1',
        focusable: true,
        rovingTabindex: 0,
        get highlighted() { return state.highlighted },
        get deletedPlaceholder() { return state.deletedPlaceholder },
        get pendingStatus() { return state.pendingStatus },
        onopenreplies,
        oncopylink,
      },
    })
    try {
      flushSync()
      const article = host.querySelector('article.ui-message-row')!
      expect(article.getAttribute('aria-current')).toBe('true')

      const buttons = queryAll(host, 'footer button')
      expect(buttons.map(b => b.textContent?.trim())).toEqual(['返信', 'リンクをコピー'])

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
      expect(links).toHaveLength(4)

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

      // Same-origin non-app URL, external URL, and mailto keep target="_blank" rel="noopener noreferrer"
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
})
