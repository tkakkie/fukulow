import { mount, unmount } from 'svelte'
import { describe, expect, it, vi } from 'vitest'
import { settle } from './adapter-test-helpers.svelte'
import Composer from './Composer.svelte'
import { createComposerDrafts } from './composer-drafts'
import { createDraftStore } from './drafts'
import { installMiniDom, MiniDomEvent, type MiniElement } from './svelte-dom-test-helpers'
import MessageBody from './ui/MessageBody.svelte'

const dom = installMiniDom()

function findButton(root: MiniElement, ariaLabel: string): MiniElement {
  const btn = root.querySelectorAll('button').find((el) => el.getAttribute('aria-label') === ariaLabel)
  if (!btn) throw new Error(`Button not found: ${ariaLabel}`)
  return btn
}

describe('Composer bold and inline code buttons (#1609)', () => {
  it('wraps selection, inserts at caret, returns focus, supports keyboard activation, and has no side effects', async () => {
    const props = $state({ body: 'こんにちは世界', disabled: false })
    const submit = vi.fn(async () => true)
    const onmentionrequest = vi.fn()
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        get disabled() { return props.disabled },
        oninput: (body) => { props.body = body },
        onsubmit: submit,
        onmentionrequest,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    const boldBtn = findButton(host, '太字にする')
    const codeBtn = findButton(host, 'インラインコードにする')

    expect(boldBtn.getAttribute('title')).toBe('太字にする')
    expect(codeBtn.getAttribute('title')).toBe('インラインコードにする')
    expect(boldBtn.getAttribute('type')).toBe('button')
    expect(codeBtn.getAttribute('type')).toBe('button')
    expect(boldBtn.getAttribute('tabindex')).toBeNull()
    expect(codeBtn.getAttribute('tabindex')).toBeNull()

    // Pointer activation: pointerdown prevents blur, click wraps selection and returns focus
    textarea.focus()
    textarea.selectionStart = 5
    textarea.selectionEnd = 7
    const pd = new MiniDomEvent('pointerdown', { bubbles: true, cancelable: true })
    boldBtn.dispatchEvent(pd)
    expect(pd.defaultPrevented).toBe(true)
    boldBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
    await settle()

    expect(props.body).toBe('こんにちは**世界**')
    expect(dom.doc.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe(7)
    expect(textarea.selectionEnd).toBe(9)

    // Keyboard activation: focus moves to the button (simulating Tab), then click fires (Enter/Space)
    textarea.selectionStart = props.body.length
    textarea.selectionEnd = props.body.length
    codeBtn.focus()
    expect(dom.doc.activeElement).toBe(codeBtn)
    codeBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
    await settle()

    expect(props.body).toBe('こんにちは**世界**``')
    expect(dom.doc.activeElement).toBe(textarea)
    expect(textarea.selectionStart).toBe('こんにちは**世界**`'.length)
    expect(textarea.selectionEnd).toBe('こんにちは**世界**`'.length)
    expect(submit).not.toHaveBeenCalled()
    expect(onmentionrequest).not.toHaveBeenCalled()

    await unmount(instance)
  })

  it('blocks formatting during IME composition and when disabled', async () => {
    const props = $state({ body: 'テスト', disabled: false })
    const oninput = vi.fn((body: string) => { props.body = body })
    const submit = vi.fn(async () => true)
    const host = dom.doc.createElement('div')
    dom.doc.body.appendChild(host)
    const instance = mount(Composer, {
      target: host as unknown as Element,
      props: {
        get value() { return props.body },
        get disabled() { return props.disabled },
        oninput,
        onsubmit: submit,
      },
    })
    await settle()

    const textarea = host.querySelector('textarea')!
    const boldBtn = findButton(host, '太字にする')
    const codeBtn = findButton(host, 'インラインコードにする')

    textarea.focus()
    textarea.selectionStart = 0
    textarea.selectionEnd = 3
    textarea.dispatchEvent(new MiniDomEvent('compositionstart', { bubbles: true }))
    await settle()

    boldBtn.dispatchEvent(new MiniDomEvent('pointerdown', { bubbles: true, cancelable: true }))
    boldBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
    codeBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
    await settle()
    expect(props.body).toBe('テスト')
    expect(oninput).not.toHaveBeenCalled()

    // After compositionend, formatting works again
    textarea.dispatchEvent(new MiniDomEvent('compositionend', { bubbles: true }))
    await settle()
    boldBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
    await settle()
    expect(props.body).toBe('**テスト**')

    // Disabled Composer disables both buttons and blocks formatting
    props.disabled = true
    await settle()
    expect(boldBtn.disabled).toBe(true)
    expect(codeBtn.disabled).toBe(true)
    const callsBefore = oninput.mock.calls.length
    textarea.selectionStart = 0
    textarea.selectionEnd = 0
    codeBtn.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
    await settle()
    expect(props.body).toBe('**テスト**')
    expect(oninput).toHaveBeenCalledTimes(callsBefore)
    expect(submit).not.toHaveBeenCalled()

    await unmount(instance)
  })

  it('keeps Mention and emoji chooser precedence over Tab and Enter', async () => {
    const props = $state({
      body: '',
      members: [{ id: '123e4567-e89b-12d3-a456-426614174000', name: '田中', role: 'member' as const }],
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

    // Mention chooser takes Enter
    textarea.value = '@田'
    textarea.selectionStart = 2
    textarea.selectionEnd = 2
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    await settle()
    expect(host.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('メンションするメンバー')
    const enter = new MiniDomEvent('keydown', { bubbles: true, cancelable: true, key: 'Enter' })
    textarea.dispatchEvent(enter)
    expect(enter.defaultPrevented).toBe(true)
    await settle()
    expect(props.body).toBe('@{member:123e4567-e89b-12d3-a456-426614174000} ')
    expect(submit).not.toHaveBeenCalled()

    // Emoji chooser takes Tab (does not yield to format buttons)
    const withEmoji = `${props.body}:いい`
    textarea.value = withEmoji
    textarea.selectionStart = withEmoji.length
    textarea.selectionEnd = withEmoji.length
    textarea.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
    await settle()
    expect(host.querySelector('[role="listbox"]')?.getAttribute('aria-label')).toBe('絵文字の候補')
    const tab = new MiniDomEvent('keydown', { bubbles: true, cancelable: true, key: 'Tab' })
    textarea.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(true)
    await settle()
    expect(props.body).toBe('@{member:123e4567-e89b-12d3-a456-426614174000} 👍')
    expect(submit).not.toHaveBeenCalled()

    await unmount(instance)
  })

  it('keeps formatted drafts isolated per target (main, Topic, Reply, DM) and renders bold/inline code via MessageBody', async () => {
    const store = createDraftStore()
    const scoped = store.scope()
    const drafts = createComposerDrafts({ organizationId: 'org-1', drafts: scoped })

    const targets = {
      main: { channelId: 'ch-1' },
      topic: { channelId: 'ch-1', topicId: 'top-1' },
      reply: { channelId: 'ch-1', replyRootId: 'msg-1' },
      dm: { channelId: 'dm-1' },
    }
    drafts.setDraft(targets.main, 'main text')
    drafts.setDraft(targets.topic, 'topic text')
    drafts.setDraft(targets.reply, 'reply text')
    drafts.setDraft(targets.dm, 'dm text')

    // Format each target independently through Composer's oninput -> drafts.setDraft
    for (const [name, target, kind, start, end, expected] of [
      ['main', targets.main, '太字にする', 0, 4, '**main** text'],
      ['topic', targets.topic, 'インラインコードにする', 0, 5, '`topic` text'],
      ['reply', targets.reply, '太字にする', 0, 5, '**reply** text'],
      ['dm', targets.dm, 'インラインコードにする', 0, 2, '`dm` text'],
    ] as const) {
      const state = $state({
        body: drafts.getScoped(target).draft,
      })
      const host = dom.doc.createElement('div')
      dom.doc.body.appendChild(host)
      const instance = mount(Composer, {
        target: host as unknown as Element,
        props: {
          get value() { return state.body },
          oninput: (body) => {
            drafts.setDraft(target, body)
            state.body = drafts.getScoped(target).draft
          },
          onsubmit: async () => true,
        },
      })
      await settle()
      const textarea = host.querySelector('textarea')!
      textarea.focus()
      textarea.selectionStart = start
      textarea.selectionEnd = end
      findButton(host, kind).dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      await settle()
      expect(drafts.getScoped(target).draft, `${name} target draft`).toBe(expected)
      await unmount(instance)
    }

    // All four targets retain their own formatted drafts independently
    expect(drafts.getChannel('ch-1').draft).toBe('**main** text')
    expect(drafts.getScoped(targets.topic).draft).toBe('`topic` text')
    expect(drafts.getScoped(targets.reply).draft).toBe('**reply** text')
    expect(drafts.getChannel('dm-1').draft).toBe('`dm` text')

    // Render check through the existing MessageBody renderer
    const renderHost = dom.doc.createElement('div')
    dom.doc.body.appendChild(renderHost)
    const rendered = mount(MessageBody, {
      target: renderHost as unknown as Element,
      props: {
        body: '**main** と `code()`',
        bodyId: 'msg-formatted-1',
      },
    })
    await settle()

    const strong = renderHost.querySelector('strong.ui-message-body__bold')
    const code = renderHost.querySelector('code.ui-message-body__inline-code')
    expect(strong?.textContent).toBe('main')
    expect(code?.textContent).toBe('code()')

    await unmount(rendered)
  })
})
