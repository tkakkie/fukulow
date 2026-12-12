import { mount, unmount } from 'svelte'
import { expect, it, vi } from 'vitest'
import { settle } from './adapter-test-helpers.svelte'
import Composer from './Composer.svelte'
import { installMiniDom } from './svelte-dom-test-helpers'

const dom = installMiniDom()

it('shows the length hint near the limit without a live role or a send change (#1631)', async () => {
  const props = $state({ body: 'a'.repeat(3599) })
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const instance = mount(Composer, {
    target: host as unknown as Element,
    props: {
      get value() { return props.body },
      oninput: (body: string) => { props.body = body },
      onsubmit: vi.fn(async () => true),
    },
  })
  await settle()
  const textarea = host.querySelector('textarea')!
  const send = host.querySelectorAll('button').find(el => el.getAttribute('type') === 'submit')!
  const hint = () => host.querySelectorAll('p').find(el => el.getAttribute('id')?.endsWith('-length'))

  expect(hint()).toBeUndefined()
  expect(textarea.getAttribute('aria-describedby')).toBeNull()
  expect(send.hasAttribute('disabled')).toBe(false)

  props.body = 'a'.repeat(3600)
  await settle()
  expect(hint()?.textContent).toBe('残り400文字')
  expect(textarea.getAttribute('aria-describedby')).toBe(hint()?.getAttribute('id'))
  expect(hint()?.getAttribute('role')).toBeNull()
  expect(hint()?.getAttribute('aria-live')).toBeNull()

  props.body = 'a'.repeat(4001)
  await settle()
  expect(hint()?.textContent).toBe('上限を1文字超えています。4000文字以内にしてください。')
  expect(hint()?.getAttribute('class')).toContain('composer__length--over')
  expect(host.querySelectorAll('[role="alert"]')).toHaveLength(0)
  expect(send.hasAttribute('disabled')).toBe(false)

  props.body = 'short'
  await settle()
  expect(hint()).toBeUndefined()
  expect(textarea.getAttribute('aria-describedby')).toBeNull()
  unmount(instance)
  host.remove()
})
