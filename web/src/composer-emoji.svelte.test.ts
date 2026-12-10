import { mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { settle } from './adapter-test-helpers.svelte'
import Composer from './Composer.svelte'
import { installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'

const dom = installMiniDom()

describe('Composer emoji shortcodes (#1577)', () => {
  it('supports keyboard selection and Enter/Tab insertion with ARIA wiring and caret placement', async () => {
    const props = $state({
      body: '',
      disabled: false,
      members: [{ id: '123e4567-e89b-12d3-a456-426614174000', name: '田中', role: 'member' as const }],
    })
    const submit = vi.fn(async () => true)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        get disabled() { return props.disabled },
        get members() { return props.members },
        oninput: (body) => { props.body = body },
        onsubmit: submit,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    function type(text: string, caret = text.length, composing = false) {
      textarea.value = text
      textarea.selectionStart = caret
      textarea.selectionEnd = caret
      const e = new MiniDomEvent('input', { bubbles: true })
      e.isComposing = composing
      textarea.dispatchEvent(e)
    }
    function key(k: string, opts: { composing?: boolean; keyCode?: number; shift?: boolean } = {}) {
      const e = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
      e.key = k
      e.isComposing = opts.composing ?? false
      if (opts.keyCode !== undefined) e.keyCode = opts.keyCode
      e.shiftKey = opts.shift ?? false
      textarea.dispatchEvent(e)
      return e
    }

    // Empty query `:` does not open listbox
    type(':')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // `:い` matches multiple entries (いいね, よくない, 笑い, 悲しい, お祝い, 見ています, すごい)
    type('こんにちは :い')
    await settle()
    const list = host.querySelector('[role="listbox"]')!
    expect(list.getAttribute('aria-label')).toBe('絵文字の候補')
    expect(textarea.getAttribute('aria-controls')).toBe(list.id)
    const options = host.querySelectorAll('[role="option"]')
    expect(options.length).toBeGreaterThan(1)
    expect(options[0].textContent).toBe('👍 いいね')
    expect(options[1].textContent).toBe('👎 よくない')
    expect(textarea.getAttribute('aria-activedescendant')).toBe(options[0].id)

    // ArrowDown selects second option, Enter inserts it and moves caret after emoji
    key('ArrowDown')
    await settle()
    expect(options[1].getAttribute('aria-selected')).toBe('true')
    expect(textarea.getAttribute('aria-activedescendant')).toBe(options[1].id)

    const enter = key('Enter')
    expect(enter.defaultPrevented).toBe(true)
    await settle()
    expect(props.body).toBe('こんにちは 👎')
    expect(textarea.selectionStart).toBe('こんにちは 👎'.length)
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    expect(submit).not.toHaveBeenCalled()

    // Tab also inserts and preserves trailing text
    type('前 :いい 後', '前 :いい'.length)
    await settle()
    expect(host.querySelectorAll('[role="option"]').map((el) => el.textContent)).toEqual(['👍 いいね'])
    const tab = key('Tab')
    expect(tab.defaultPrevented).toBe(true)
    await settle()
    expect(props.body).toBe('前 👍 後')
    expect(textarea.selectionStart).toBe('前 👍'.length)
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    expect(submit).not.toHaveBeenCalled()

    await unmount(instance)
  })

  it('dismisses on Escape until query changes, respects IME composing, yields to Mentions, and hides when disabled', async () => {
    const props = $state({
      body: '',
      disabled: false,
      members: [
        { id: '123e4567-e89b-12d3-a456-426614174000', name: ':いい', role: 'member' as const },
        { id: '123e4567-e89b-12d3-a456-426614174001', name: '田中', role: 'member' as const },
      ],
    })
    const submit = vi.fn(async () => true)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        get disabled() { return props.disabled },
        get members() { return props.members },
        oninput: (body) => { props.body = body },
        onsubmit: submit,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    function type(text: string, composing = false) {
      textarea.value = text
      textarea.selectionStart = text.length
      textarea.selectionEnd = text.length
      const e = new MiniDomEvent('input', { bubbles: true })
      e.isComposing = composing
      textarea.dispatchEvent(e)
    }
    function key(k: string, opts: { composing?: boolean; keyCode?: number } = {}) {
      const e = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
      e.key = k
      e.isComposing = opts.composing ?? false
      if (opts.keyCode !== undefined) e.keyCode = opts.keyCode
      textarea.dispatchEvent(e)
      return e
    }

    // Esc dismisses and stays dismissed until query changes
    type(':いい')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    const esc = key('Escape')
    expect(esc.defaultPrevented).toBe(true)
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // Changing query reopens
    type(':いいね')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)

    // IME composing keydown does not insert or submit
    expect(key('Enter', { composing: true }).defaultPrevented).toBe(false)
    expect(key('Tab', { keyCode: 229 }).defaultPrevented).toBe(false)
    await settle()
    expect(props.body).toBe(':いいね')
    expect(submit).not.toHaveBeenCalled()

    // Tracked compositionstart guards keydown even when Enter carries neither isComposing nor 229
    textarea.dispatchEvent(new MiniDomEvent('compositionstart', { bubbles: true }))
    await settle()
    expect(key('Enter', { composing: false, keyCode: 13 }).defaultPrevented).toBe(false)
    await settle()
    expect(props.body).toBe(':いいね')
    expect(submit).not.toHaveBeenCalled()
    textarea.dispatchEvent(new MiniDomEvent('compositionend', { bubbles: true }))
    await settle()

    // Esc-dismissed emoji list stays closed after composition cancel for the same query
    type(':いい')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    expect(key('Escape').defaultPrevented).toBe(true)
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    textarea.dispatchEvent(new MiniDomEvent('compositionstart', { bubbles: true }))
    type(':いいa', true)
    type(':いい', true)
    textarea.dispatchEvent(new MiniDomEvent('compositionend', { bubbles: true }))
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // Committed composition that changes the query reopens the emoji list
    textarea.dispatchEvent(new MiniDomEvent('compositionstart', { bubbles: true }))
    type(':いいね', true)
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    textarea.dispatchEvent(new MiniDomEvent('compositionend', { bubbles: true }))
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)

    // Mention dismissal stays closed after composition cancel (same as main)
    type('@田')
    await settle()
    expect(host.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('メンションするメンバー')
    expect(key('Escape').defaultPrevented).toBe(true)
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    textarea.dispatchEvent(new MiniDomEvent('compositionstart', { bubbles: true }))
    textarea.dispatchEvent(new MiniDomEvent('compositionend', { bubbles: true }))
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // Disabled Composer shows nothing
    type(':いい')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    props.disabled = true
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    await unmount(instance)
  })

  it('tracks collapsed caret moves, validates live selection before accepting, and updates ARIA when switching lists', async () => {
    const props = $state({
      body: '',
      members: [{ id: '123e4567-e89b-12d3-a456-426614174001', name: '田中', role: 'member' as const }],
    })
    const submit = vi.fn(async () => true)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        get members() { return props.members },
        oninput: (body) => { props.body = body },
        onsubmit: submit,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    textarea.focus()
    function type(text: string, caret = text.length) {
      textarea.value = text
      textarea.selectionStart = caret
      textarea.selectionEnd = caret
      textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    }
    function moveCaret(start: number, end = start, eventType?: 'keyup' | 'click' | 'selectionchange') {
      textarea.selectionStart = start
      textarea.selectionEnd = end
      if (eventType === 'selectionchange') {
        dom.doc.dispatchEvent(new MiniDomEvent('selectionchange'))
      } else if (eventType) {
        textarea.dispatchEvent(new MiniDomEvent(eventType, { bubbles: true }))
      }
    }
    function key(k: string) {
      const e = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
      e.key = k
      textarea.dispatchEvent(e)
      return e
    }

    // Moving caret away via keyup closes the emoji list; Tab does not replace and Enter submits normally
    type(':いいね')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    moveCaret(0, 0, 'keyup')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    expect(key('Tab').defaultPrevented).toBe(false)
    expect(props.body).toBe(':いいね')
    expect(key('Enter').defaultPrevented).toBe(true)
    expect(submit).toHaveBeenCalledTimes(1)

    // selectionchange and click also close the list on collapsed caret moves
    type(':いいね')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    moveCaret(0, 0, 'selectionchange')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    type(':いいね')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    moveCaret(0, 0, 'click')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // Live selection validation before accepting (even if no keyup/selectionchange fired yet)
    type(':いいね')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    moveCaret(0, 0)
    expect(key('Tab').defaultPrevented).toBe(false)
    await settle()
    expect(props.body).toBe(':いいね')
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // Non-collapsed selection closes the list and does not accept
    type(':いいね')
    await settle()
    moveCaret(0, 4)
    textarea.dispatchEvent(new MiniDomEvent('select', { bubbles: true }))
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    expect(key('Tab').defaultPrevented).toBe(false)
    expect(props.body).toBe(':いいね')

    // Switching between Mention and Emoji lists updates aria-controls and aria-activedescendant
    type('@田 :いい', '@田 :いい'.length)
    await settle()
    const emojiList = host.querySelector('[role="listbox"]')!
    const emojiOption = host.querySelector('[role="option"]')!
    expect(emojiList.getAttribute('aria-label')).toBe('絵文字の候補')
    expect(textarea.getAttribute('aria-controls')).toBe(emojiList.id)
    expect(textarea.getAttribute('aria-activedescendant')).toBe(emojiOption.id)

    moveCaret(2, 2, 'keyup')
    await settle()
    const mentionList = host.querySelector('[role="listbox"]')!
    const mentionOption = host.querySelector('[role="option"]')!
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    expect(mentionList.getAttribute('aria-label')).toBe('メンションするメンバー')
    expect(mentionList.id).not.toBe(emojiList.id)
    expect(textarea.getAttribute('aria-controls')).toBe(mentionList.id)
    expect(textarea.getAttribute('aria-activedescendant')).toBe(mentionOption.id)

    moveCaret('@田 :いい'.length, '@田 :いい'.length, 'selectionchange')
    await settle()
    const emojiListAgain = host.querySelector('[role="listbox"]')!
    const emojiOptionAgain = host.querySelector('[role="option"]')!
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    expect(emojiListAgain.getAttribute('aria-label')).toBe('絵文字の候補')
    expect(textarea.getAttribute('aria-controls')).toBe(emojiListAgain.id)
    expect(textarea.getAttribute('aria-activedescendant')).toBe(emojiOptionAgain.id)

    moveCaret(3, 3, 'click')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    expect(textarea.getAttribute('aria-controls')).toBeNull()
    expect(textarea.getAttribute('aria-activedescendant')).toBeNull()

    await unmount(instance)
  })

  it('accepts a Mention on Enter with a range selection inside the query without submitting', async () => {
    const props = $state({
      body: '',
      members: [{ id: '123e4567-e89b-12d3-a456-426614174001', name: '田中', role: 'member' as const }],
    })
    const submit = vi.fn(async () => true)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        get members() { return props.members },
        oninput: (body) => { props.body = body },
        onsubmit: submit,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    textarea.focus()
    textarea.value = '@田中'
    textarea.selectionStart = 3
    textarea.selectionEnd = 3
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    await settle()

    // Select '中' (selectionStart = 2, selectionEnd = 3), matching '@田'
    textarea.selectionStart = 2
    textarea.selectionEnd = 3
    textarea.dispatchEvent(new MiniDomEvent('select', { bubbles: true }))
    await settle()
    expect(host.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('メンションするメンバー')

    const enter = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
    enter.key = 'Enter'
    textarea.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(true)
    await settle()
    expect(props.body).toBe('@{member:123e4567-e89b-12d3-a456-426614174001} 中')
    expect(submit).not.toHaveBeenCalled()

    await unmount(instance)
  })

  it('closes the emoji list on a range selection inside the query', async () => {
    const props = $state({ body: '' })
    const submit = vi.fn(async () => true)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        oninput: (body) => { props.body = body },
        onsubmit: submit,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    textarea.focus()
    textarea.value = ':いいね'
    textarea.selectionStart = 4
    textarea.selectionEnd = 4
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    await settle()
    expect(host.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('絵文字の候補')

    // Select 'ね' (selectionStart = 3, selectionEnd = 4)
    textarea.selectionStart = 3
    textarea.selectionEnd = 4
    textarea.dispatchEvent(new MiniDomEvent('select', { bubbles: true }))
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    const tab = new MiniDomEvent('keydown', { bubbles: true, cancelable: true })
    tab.key = 'Tab'
    textarea.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
    expect(props.body).toBe(':いいね')

    await unmount(instance)
  })
})
