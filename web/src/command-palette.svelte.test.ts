import { flushSync, mount, tick, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import CommandPalette from './CommandPalette.svelte'
import ShortcutListDialog from './ShortcutListDialog.svelte'
import type { PaletteCommand, PaletteItem } from './command-palette'
import { installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'

const dom = installMiniDom()

function makeChannelItem(id: string, name: string): PaletteItem {
  return {
    id: `channel:${id}`,
    group: 'channel',
    label: `# ${name}`,
    command: { kind: 'select-channel', channelId: id },
  }
}

describe('CommandPalette.svelte and ShortcutListDialog.svelte (#215)', () => {
  it('keeps the active option by ID when live updates insert or remove results above it', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const onselect = vi.fn<(command: PaletteCommand) => void>()
    const state = $state({
      open: true,
      items: [
        makeChannelItem('c1', 'general'),
        makeChannelItem('c2', 'design'),
        makeChannelItem('c3', 'random'),
      ] as PaletteItem[],
    })

    const instance = mount(CommandPalette, {
      target: host as unknown as Element,
      props: {
        get open() { return state.open },
        get items() { return state.items },
        platform: 'mac',
        onselect,
        onclose: () => { state.open = false },
      },
    })
    flushSync()
    await tick()

    const dialog = host.querySelector('dialog')!
    const input = host.querySelector('input[role="combobox"]')!
    expect(dialog).not.toBeNull()
    expect(input).not.toBeNull()

    // Move active highlight to c2
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    flushSync()
    await tick()

    const c2OptionBefore = host
      .querySelectorAll('[role="option"]')
      .find((el) => el.textContent?.includes('# design'))!
    expect(c2OptionBefore.getAttribute('aria-selected')).toBe('true')
    const c2Id = c2OptionBefore.getAttribute('id')
    expect(input.getAttribute('aria-activedescendant')).toBe(c2Id)

    // Live Channel update inserts c0 above c2
    state.items = [
      makeChannelItem('c0', 'announcements'),
      makeChannelItem('c1', 'general'),
      makeChannelItem('c2', 'design'),
      makeChannelItem('c3', 'random'),
    ]
    flushSync()
    await tick()

    // Active highlight must remain on c2, not shift to c1
    const c2OptionAfter = host
      .querySelectorAll('[role="option"]')
      .find((el) => el.textContent?.includes('# design'))!
    expect(c2OptionAfter.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(c2Id)

    // Pressing Enter must open c2
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    flushSync()
    expect(onselect).toHaveBeenCalledTimes(1)
    expect(onselect).toHaveBeenCalledWith({ kind: 'select-channel', channelId: 'c2' })

    unmount(instance)
    host.remove()
  })

  it('clears the active selection and dispatches nothing on Enter when a live update removes the highlighted option', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const onselect = vi.fn<(command: PaletteCommand) => void>()
    const nextUnreadItem: PaletteItem = {
      id: 'action:nav-next-unread',
      group: 'action',
      label: '次の未読へ移動',
      shortcut: '⌥⇧↓',
      command: { kind: 'nav-next-unread' },
    }
    const state = $state({
      open: true,
      items: [
        makeChannelItem('c1', 'general'),
        makeChannelItem('c2', 'design'),
        nextUnreadItem,
      ] as PaletteItem[],
    })

    const instance = mount(CommandPalette, {
      target: host as unknown as Element,
      props: {
        get open() { return state.open },
        get items() { return state.items },
        platform: 'mac',
        onselect,
        onclose: () => { state.open = false },
      },
    })
    flushSync()
    await tick()

    const input = host.querySelector('input[role="combobox"]')!
    expect(input).not.toBeNull()

    // Highlight "next Unread" (3rd option: ArrowUp wraps from first option to last)
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }))
    flushSync()
    await tick()

    const unreadOption = host
      .querySelectorAll('[role="option"]')
      .find((el) => el.textContent?.includes('次の未読へ移動'))!
    expect(unreadOption.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(unreadOption.getAttribute('id'))

    // Live update removes "next Unread" before Enter is pressed
    state.items = [
      makeChannelItem('c1', 'general'),
      makeChannelItem('c2', 'design'),
    ]
    flushSync()
    await tick()

    // Active selection must be cleared, not silently moved to c1
    expect(input.getAttribute('aria-activedescendant')).toBeNull()
    expect(host.querySelectorAll('[role="option"][aria-selected="true"]')).toHaveLength(0)

    // Pressing Enter with no explicit active option must not open any Channel
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    flushSync()
    expect(onselect).not.toHaveBeenCalled()

    // Explicitly stepping with ArrowDown selects the first Channel again
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    flushSync()
    await tick()
    const firstOption = host.querySelectorAll('[role="option"]')[0]
    expect(firstOption.getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(firstOption.getAttribute('id'))

    unmount(instance)
    host.remove()
  })

  it('keeps no active item and ignores Enter when a query starts with zero matches and a Topic arrives later', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const onselect = vi.fn<(command: PaletteCommand) => void>()
    const topicItem: PaletteItem = {
      id: 'topic:c1:t1',
      group: 'topic',
      label: 'リリース準備',
      command: { kind: 'select-topic', topicId: 't1' },
    }
    const state = $state({
      open: true,
      items: [makeChannelItem('c1', 'general')] as PaletteItem[],
    })

    const instance = mount(CommandPalette, {
      target: host as unknown as Element,
      props: {
        get open() { return state.open },
        get items() { return state.items },
        platform: 'mac',
        onselect,
        onclose: () => { state.open = false },
      },
    })
    flushSync()
    await tick()

    const input = host.querySelector('input[role="combobox"]')!
    expect(input).not.toBeNull()

    // Query starts with zero matches before the Topic finishes loading
    input.value = 'リリース準備'
    input.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    flushSync()
    await tick()

    expect(host.querySelectorAll('[role="option"]')).toHaveLength(0)
    expect(input.getAttribute('aria-activedescendant')).toBeNull()

    // Matching Topic arrives later via live update
    state.items = [makeChannelItem('c1', 'general'), topicItem]
    flushSync()
    await tick()

    const options = host.querySelectorAll('[role="option"]')
    expect(options).toHaveLength(1)
    expect(options[0].textContent).toContain('リリース準備')
    expect(options[0].getAttribute('aria-selected')).toBe('false')
    expect(input.getAttribute('aria-activedescendant')).toBeNull()

    // Enter must do nothing until an option is explicitly highlighted
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    flushSync()
    expect(onselect).not.toHaveBeenCalled()

    // ArrowDown highlights the arrived Topic, then Enter selects it
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }))
    flushSync()
    await tick()
    expect(options[0].getAttribute('aria-selected')).toBe('true')
    expect(input.getAttribute('aria-activedescendant')).toBe(options[0].getAttribute('id'))

    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
    flushSync()
    expect(onselect).toHaveBeenCalledTimes(1)
    expect(onselect).toHaveBeenCalledWith({ kind: 'select-topic', topicId: 't1' })

    unmount(instance)
    host.remove()
  })

  it('restores focus to an explicit rail button invoker even when focus remained on the Composer', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const railBtn = dom.doc.createElement('button')
    railBtn.setAttribute('aria-label', 'コマンドパレットを開く(⌘K)')
    const composer = dom.doc.createElement('textarea')
    composer.setAttribute('aria-label', 'メッセージ')
    host.appendChild(railBtn)
    host.appendChild(composer)

    // Focus stays on Composer while pointer click opens the palette from railBtn
    composer.focus()
    expect(dom.doc.activeElement).toBe(composer)

    const state = $state({
      open: false,
      returnFocusTarget: null as HTMLElement | null,
    })

    const instance = mount(CommandPalette, {
      target: host as unknown as Element,
      props: {
        get open() { return state.open },
        items: [makeChannelItem('c1', 'general')],
        platform: 'mac',
        get returnFocusTarget() { return state.returnFocusTarget },
        returnFocusFallback: composer as unknown as HTMLElement,
        onclose: () => {
          state.open = false
          state.returnFocusTarget = null
        },
      } as Record<string, unknown>,
    })
    flushSync()

    // Simulate rail button pointer click that leaves document.activeElement on composer
    state.returnFocusTarget = railBtn as unknown as HTMLElement
    state.open = true
    flushSync()
    await tick()
    await tick()

    const input = host.querySelector('input[role="combobox"]')!
    expect(dom.doc.activeElement).toBe(input)

    // Press Escape to close; focus must return to railBtn, not composer
    input.dispatchEvent(new MiniDomEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    flushSync()
    await tick()
    await tick()

    expect(dom.doc.activeElement).toBe(railBtn)

    unmount(instance)
    host.remove()
  })

  it('ShortcutListDialog exposes its scrollable list as a named tab stop reachable by Tab', async () => {
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)

    const instance = mount(ShortcutListDialog, {
      target: host as unknown as Element,
      props: {
        open: true,
        platform: 'mac',
        onclose: () => {},
      },
    })
    flushSync()
    await tick()

    const dialog = host.querySelector('dialog')!
    const scrollRegion = dialog.querySelector('[role="region"][tabindex="0"]')
    expect(scrollRegion).not.toBeNull()
    expect(scrollRegion?.getAttribute('aria-label')?.trim().length).toBeGreaterThan(0)

    const closeBtn = dialog.querySelector('button')!
    expect(closeBtn).not.toBeNull()

    // Initial focus lands on the scroll region, Tab moves to close button, Tab wraps back to scroll region
    expect(dom.doc.activeElement).toBe(scrollRegion)
    scrollRegion!.dispatchEvent(new MiniDomEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    flushSync()
    expect(dom.doc.activeElement).toBe(closeBtn)
    closeBtn.dispatchEvent(new MiniDomEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    flushSync()
    expect(dom.doc.activeElement).toBe(scrollRegion)

    unmount(instance)
    host.remove()
  })
})
