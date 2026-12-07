import { flushSync, mount, tick, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { installMiniDom } from './svelte-dom-test-helpers'
import Dialog from './ui/Dialog.svelte'

const dom = installMiniDom()

describe('Dialog.svelte open/close lifecycle (#1421)', () => {
  it('keeps the native <dialog> open in the top layer when parent replaces state while open stays true', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const opener = dom.doc.createElement('button')
    opener.textContent = '開く'
    host.appendChild(opener)
    opener.focus()

    let state = $state.raw({ open: true, page: 1 })
    const oncancel = vi.fn()

    const instance = mount(Dialog, {
      target: host as unknown as Element,
      props: {
        get open() { return state.open },
        get title() { return `ページ ${state.page}` },
        cancelLabel: '閉じる',
        oncancel,
      },
    })
    flushSync()
    await tick()

    const dialog = dom.doc.querySelector('dialog:modal')
    expect(dialog).not.toBeNull()
    expect(dialog!.open).toBe(true)

    const closeBtn = dialog!.querySelector('button')!
    expect(dom.doc.activeElement).toBe(closeBtn)

    const closeSpy = vi.fn()
    dialog!.addEventListener('close', closeSpy)

    // Replace the entire state object while state.open stays true (like a reactor-list page load).
    state = { open: true, page: 2 }
    flushSync()
    await tick()

    expect(closeSpy).not.toHaveBeenCalled()
    expect(dialog!.open).toBe(true)
    expect(dom.doc.querySelector('dialog:modal')).toBe(dialog)
    expect(dom.doc.activeElement).toBe(closeBtn)

    // Closing still closes the native dialog and restores focus to the opener.
    state = { open: false, page: 2 }
    flushSync()
    await tick()

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(dialog!.open).toBe(false)
    expect(dom.doc.querySelector('dialog:modal')).toBeNull()
    expect(dom.doc.activeElement).toBe(opener)

    // Reopening creates and opens a new modal dialog cleanly.
    state = { open: true, page: 3 }
    flushSync()
    await tick()

    const reopened = dom.doc.querySelector('dialog:modal')
    expect(reopened).not.toBeNull()
    expect(reopened!.open).toBe(true)

    await unmount(instance)
  })

  it('closes the native <dialog> when unmounted while open', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const instance = mount(Dialog, {
      target: host as unknown as Element,
      props: {
        open: true,
        title: 'アンマウント確認',
        cancelLabel: '閉じる',
        oncancel: vi.fn(),
      },
    })
    flushSync()
    await tick()

    const dialog = dom.doc.querySelector('dialog:modal')
    expect(dialog).not.toBeNull()
    expect(dialog!.open).toBe(true)

    const closeSpy = vi.fn()
    dialog!.addEventListener('close', closeSpy)

    await unmount(instance)

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(dialog!.open).toBe(false)
  })

  it('does not re-run close when returnFocusFallback changes while open and uses the latest fallback on close', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const opener = dom.doc.createElement('button')
    opener.textContent = '開く'
    host.appendChild(opener)
    opener.focus()

    const fallback1 = dom.doc.createElement('button')
    const fallback2 = dom.doc.createElement('button')
    host.appendChild(fallback1)
    host.appendChild(fallback2)

    const state = $state({ open: true, fallback: fallback1 })
    const instance = mount(Dialog, {
      target: host as unknown as Element,
      props: {
        get open() { return state.open },
        get returnFocusFallback() { return state.fallback },
        title: 'フォーカス復帰',
        cancelLabel: '閉じる',
        oncancel: vi.fn(),
      },
    })
    flushSync()
    await tick()

    const dialog = dom.doc.querySelector('dialog:modal')!
    const closeSpy = vi.fn()
    dialog.addEventListener('close', closeSpy)

    state.fallback = fallback2
    flushSync()
    await tick()

    expect(closeSpy).not.toHaveBeenCalled()
    expect(dialog.open).toBe(true)

    // Remove opener so focus must fall back to the latest returnFocusFallback.
    opener.remove()
    state.open = false
    flushSync()
    await tick()

    expect(closeSpy).toHaveBeenCalledTimes(1)
    expect(dom.doc.activeElement).toBe(fallback2)

    await unmount(instance)
  })
})
