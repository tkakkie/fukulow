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

    // IME composing input does not open the emoji listbox
    type(':いい', true)
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    // compositionstart suppresses opening; compositionend allows it
    textarea.dispatchEvent(new MiniDomEvent('compositionstart', { bubbles: true }))
    type(':いい', false)
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)
    textarea.dispatchEvent(new MiniDomEvent('compositionend', { bubbles: true }))
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)

    // Mention and emoji lists never open together; Mention wins
    type('@:いい')
    await settle()
    const listboxes = host.querySelectorAll('[role="listbox"]')
    expect(listboxes).toHaveLength(1)
    expect(listboxes[0].getAttribute('aria-label')).toBe('メンションするメンバー')

    // Disabled Composer shows nothing
    type(':いい')
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(1)
    props.disabled = true
    await settle()
    expect(host.querySelectorAll('[role="listbox"]')).toHaveLength(0)

    await unmount(instance)
  })
})
