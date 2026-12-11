import { mount, unmount } from 'svelte'
import { expect, it, vi } from 'vitest'
import { channel, fakeNetwork, settle } from './adapter-test-helpers.svelte'
import ChannelOverview from './ChannelOverview.svelte'
import { createSession } from './session'
import { buttonsByText, MiniDomEvent, withMiniDom } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import WorkspaceMainView from './WorkspaceMainView.svelte'
import bodySource from './ui/MessageBody.svelte?raw'

const base = channel('a')
const editable = { ...base, capabilities: { ...base.capabilities, can_rename: { allowed: true } } }
const overviewProps = {
  onrename: async () => null,
  onarchive: async () => null,
  onrestore: async () => null,
}

it('counts Unicode scalars in the description editor, refuses 251 and saves 250 verbatim', async () => {
  await withMiniDom(async (doc) => {
    const onsave = vi.fn(async () => null)
    const onannounce = vi.fn()
    const instance = mount(ChannelOverview, {
      target: doc.body as unknown as Element,
      props: { ...overviewProps, channel: editable, ondescription: onsave, onannounce },
    })
    const section = () => doc.body.querySelector('.channel-description')!
    const button = (text: string) => buttonsByText(section(), text)[0]
    await settle()
    button('説明を追加').click()
    await settle()
    const input = section().querySelector('textarea')!
    expect(doc.activeElement).toBe(input)
    expect(section().textContent).toContain('0/250')
    const enter = async (value: string) => {
      input.value = value
      input.dispatchEvent(new MiniDomEvent('input', { bubbles: true }))
      await settle()
    }
    await enter('🙂e\u0301')
    expect(section().textContent).toContain('3/250')
    const valid = ' 🙂e\u0301\n' + '🙂'.repeat(245)
    await enter(valid + '🙂')
    expect(section().textContent).toContain('251/250')
    expect(section().textContent).toContain('説明は250文字以内で入力してください。')
    expect(button('保存').disabled).toBe(true)
    section().querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
    expect(onsave).not.toHaveBeenCalled()
    await enter(valid)
    expect(section().textContent).toContain('250/250')
    expect(button('保存').disabled).toBe(false)
    section().querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
    await settle()
    expect(onsave).toHaveBeenCalledExactlyOnceWith(valid)
    expect(onannounce).not.toHaveBeenCalled()
    expect(section().querySelector('textarea')).toBeNull()
    expect(doc.activeElement).toBe(button('説明を追加'))
    await unmount(instance)
  }, { invokeDelegatedProp: true })
})

it('shows full formatted descriptions read-only without the rename Capability or when archived', async () => {
  await withMiniDom(async (doc) => {
    const literal = '@{member:00000000-0000-4000-8000-000000000001}'
    const props = $state<{ channel: typeof base }>({ channel: { ...editable, description: '> **引用**\n> ' + literal } })
    const instance = mount(ChannelOverview, {
      target: doc.body as unknown as Element,
      props: { ...overviewProps, get channel() { return props.channel }, ondescription: vi.fn() },
    })
    const section = () => doc.body.querySelector('.channel-description')!
    await settle()
    expect(section().querySelector('blockquote')?.textContent).toBe('引用\n' + literal)
    expect(section().querySelector('strong')?.textContent).toBe('引用')
    expect(buttonsByText(section(), '説明を編集')).toHaveLength(1)
    props.channel = { ...props.channel, archived: true }
    await settle()
    expect(buttonsByText(section(), '説明を編集')).toHaveLength(0)
    expect(section().textContent).toContain(literal)
    props.channel = { ...base, description: props.channel.description }
    await settle()
    expect(buttonsByText(section(), '説明を編集')).toHaveLength(0)
    expect(section().textContent).toContain(literal)
    props.channel = base
    await settle()
    expect(doc.body.querySelector('.channel-description')).toBeNull()
    await unmount(instance)
  })
})

it('renders the header description as one ellipsized inline line with Message links and literal Mentions', async () => {
  await withMiniDom(async (doc, win) => {
    Object.defineProperty(win, 'location', { value: { origin: 'https://chat.example' } })
    const literal = '@{member:00000000-0000-4000-8000-000000000001}'
    const org = '00000000-0000-4000-8000-000000000002'
    const id = '00000000-0000-4000-8000-000000000003'
    const local = `https://chat.example/o/${org}/c/${id}`
    const external = 'https://elsewhere.example/story'
    const description = `> **見出し**\n${literal}\n${local} ${external} ${'長'.repeat(90)}`
    const net = fakeNetwork()
    const session = createSession({ organizationId: org, selfId: 'me', onEnded: vi.fn(), ...net.options() })
    const navigate = vi.fn()
    try {
      const instance = mount(WorkspaceMainView, {
        target: doc.body as unknown as Element,
        props: {
          selected: { ...base, description },
          conversationName: base.name,
          channelListStatus: 'ready',
          currentChannel: syncAdapter(session.sync).channel('a'),
          onnavigate: navigate,
        },
      })
      await settle()
      const preview = doc.body.querySelector('.description-preview')!
      expect(preview.textContent).toBe(description.replace('**見出し**', '見出し').replaceAll('\n', ' '))
      expect(preview.querySelector('blockquote')).toBeNull()
      expect(preview.querySelector('strong')?.textContent).toBe('見出し')
      expect(bodySource).toMatch(/\.description-preview\s*\{[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;[^}]*white-space: pre;/)
      const [inApp, outside] = preview.querySelectorAll('a')
      expect(inApp.getAttribute('target')).toBeNull()
      inApp.dispatchEvent(new MiniDomEvent('click', { bubbles: true, cancelable: true }))
      expect(navigate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ channelId: id }))
      expect(outside.getAttribute('target')).toBe('_blank')
      expect(outside.getAttribute('rel')).toBe('noopener noreferrer')
      await unmount(instance)
    } finally {
      session.close()
    }
  }, { observers: true, invokeDelegatedProp: true })
})
