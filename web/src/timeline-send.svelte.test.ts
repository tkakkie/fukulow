import { flushSync, mount, unmount } from 'svelte'
import { expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, sentBy, settle } from './adapter-test-helpers.svelte'
import type { SearchPresentation } from './search-anchor.svelte'
import { createSession } from './session'
import { buttonsByText, installMiniDom, MiniDomEvent } from './svelte-dom-test-helpers'
import { syncAdapter } from './sync.svelte'
import Timeline from './Timeline.svelte'
import { topicsAdapter, type TopicsAdapter } from './topics.svelte'
import { deferred } from './unread-test-helpers'

const dom = installMiniDom({ initialScrollHeight: 2000, initialClientHeight: 400 })

async function fixture(loadMainLatest?: TopicsAdapter['loadMainLatest']) {
  const net = fakeNetwork()
  const message = { ...record(1, 'A'), topic_id: null }
  const { history_generation } = message
  net.pages.A = ok({ history_generation, as_of_seq: 1, observed_seq: 1, messages: [message], has_more: false })
  const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...net.options() })
  net.lists[0].resolve(ok({ history_generation, channels: [channel('A')] }))
  net.socket.onReady()
  await settle()
  await session.sync.watch('A')
  net.subscribed('A', 1)
  await settle()
  const ch = syncAdapter(session.sync).channel('A')
  const topics = topicsAdapter(session.topics, 'A')
  const bindPin = vi.spyOn(topics, 'bindMainPin')
  if (loadMainLatest) topics.loadMainLatest = loadMainLatest
  const target = { channelId: 'A', topicId: null, messageId: message.id, createdSeq: 1 }
  const props = $state({ channel: ch, topics, channelId: 'A', selfId: 'me', search: undefined as SearchPresentation | undefined })
  const host = dom.doc.createElement('div')
  dom.doc.body.appendChild(host)
  const makeSearch = () => {
    const visit = Symbol()
    const isCurrent = () => props.search?.route?.visit === visit
    const exit = vi.fn(() => {
      if (!isCurrent()) return false
      props.search = undefined
      return true
    })
    const result: SearchPresentation = {
      target, route: { visit, isCurrent, exit },
      view: {
        target, visit, status: 'ready', lines: [{ kind: 'message', message }], messages: [message], reply: undefined,
        hasOlder: false, hasNewer: true, detached: false, paging: false, pageError: undefined, asOfSeq: 1,
      },
      latest: () => { exit() }, loadOlder: async () => {}, loadNewer: async () => {}, retry: async () => {},
    }
    return { result, exit, visit }
  }
  const instance = mount(Timeline, { target: host as unknown as Element, props })
  await settle()
  const scroll = host.querySelector('.timeline-scroll')!
  const submit = (body: string) => {
    ch.setDraft(body)
    flushSync()
    host.querySelector('form')!.dispatchEvent(new MiniDomEvent('submit', { bubbles: true, cancelable: true }))
    return net.sends.at(-1)!
  }
  const confirm = (request: ReturnType<typeof submit>) => {
    const message = sentBy('me', 2, request.body.client_message_id, request.body.body)
    net.event({ type: 'message', kind: 'create', seq: 2, message })
    return message
  }
  return {
    props, host, scroll, ch, makeSearch, submit, confirm,
    pinned: () => bindPin.mock.lastCall?.[0](),
    unwatch: () => session.sync.unwatch('A'),
    async close() { await unmount(instance); session.close() },
  }
}

it.each([false, true])('unknown echo uses the submitting Search visit when newer input is %s', async userInput => {
  const f = await fixture()
  try {
    const search = f.makeSearch()
    f.props.search = search.result
    await settle()
    f.scroll.scrollTop = 100
    f.scroll.dispatchEvent(new MiniDomEvent('scroll'))
    const request = f.submit('unknown send')
    request.resolve({ ok: false, kind: 'network' })
    await settle()
    expect(f.ch.timeline.pending[0]?.status).toBe('failed')
    expect(search.exit).not.toHaveBeenCalled()
    if (userInput) {
      f.scroll.dispatchEvent(new MiniDomEvent('wheel', { deltaY: 1 }))
      f.scroll.scrollTop = 101
      f.scroll.dispatchEvent(new MiniDomEvent('scroll'))
    }
    const anchor = f.scroll.scrollTop
    const message = f.confirm(request)
    await settle()
    expect(f.ch.timeline.pending).toHaveLength(0)
    expect(f.ch.timeline.messages.at(-1)?.id).toBe(message.id)
    if (userInput) {
      expect(f.props.search?.route?.visit).toBe(search.visit)
      expect(f.scroll.scrollTop).toBe(anchor)
      expect(search.exit).not.toHaveBeenCalled()
      buttonsByText(f.host, '最新のメッセージへ')[0].click()
      await settle()
    }
    expect(search.exit).toHaveBeenCalledTimes(1)
    expect(f.props.search).toBeUndefined()
    expect(f.scroll.scrollTop).toBe(1600)
  } finally { await f.close() }
})

it('a reused Search hit owns a fresh visit before its anchor read publishes', async () => {
  const f = await fixture()
  try {
    const a = f.makeSearch(), b = f.makeSearch()
    f.props.search = a.result
    await settle()
    f.scroll.scrollTop = 100
    f.scroll.dispatchEvent(new MiniDomEvent('scroll'))
    expect(f.pinned()).toBe(false)
    const sent = f.submit('from visit A')
    f.props.search = undefined
    f.props.search = { ...b.result, view: undefined }
    const confirmed = f.confirm(sent)
    expect(f.pinned()).toBe(false)
    sent.resolve(ok(confirmed))
    await settle()
    expect(f.ch.timeline.pending).toHaveLength(0)
    expect(a.exit).not.toHaveBeenCalled()
    expect(b.exit).not.toHaveBeenCalled()
    expect(f.props.search?.route?.visit).toBe(b.visit)
    f.props.search = b.result
    await settle()
    await settle()
    expect(f.host.querySelector('.ui-message-row--search-match')).not.toBeNull()
  } finally { await f.close() }
})

it.each([false, true])('only the confirmed submit jumps when the refusal arrives first = %s', async refusalFirst => {
  const f = await fixture()
  try {
    f.scroll.scrollTop = 200
    f.scroll.dispatchEvent(new MiniDomEvent('scroll'))
    const first = f.submit('M1')
    const second = f.submit('M2')
    const refuse = () => second.resolve({ ok: false, kind: 'http', status: 413, error: 'invalid_body' })
    await settle()
    expect(f.scroll.scrollTop).toBe(200)
    if (refusalFirst) {
      refuse()
      await settle()
      expect(f.scroll.scrollTop).toBe(200)
    }
    const confirmed = f.confirm(first)
    await settle()
    expect(f.scroll.scrollTop).toBe(1600)
    f.scroll.dispatchEvent(new MiniDomEvent('wheel', { deltaY: -1 }))
    f.scroll.scrollTop = 210
    f.scroll.dispatchEvent(new MiniDomEvent('scroll'))
    if (!refusalFirst) refuse()
    first.resolve(ok(confirmed))
    await settle()
    expect(f.scroll.scrollTop).toBe(210)
    expect(f.ch.timeline.pending).toMatchObject([{ body: 'M2', status: 'failed' }])
  } finally { await f.close() }
})

it('unwatch releases a send placement before its first frame', async () => {
  const f = await fixture()
  try {
    f.scroll.scrollTop = 150
    f.scroll.dispatchEvent(new MiniDomEvent('scroll'))
    const request = f.submit('own Message')
    f.confirm(request)
    expect(f.pinned()).toBe(true)
    await f.unwatch()
    await settle()
    expect(f.scroll.scrollTop).toBe(150)
  } finally { await f.close() }
})

it('an accepted Search exit cannot place into a reopened hit while Latest waits', async () => {
  const read = deferred<undefined>()
  const started = deferred<() => boolean>()
  const f = await fixture(isCurrent => {
    if (isCurrent) started.resolve(isCurrent)
    return read.promise
  })
  try {
    const a = f.makeSearch(), b = f.makeSearch()
    f.props.search = a.result
    await settle()
    const request = f.submit('from Search A')
    f.confirm(request)
    const place = await started.promise
    expect(a.exit).toHaveBeenCalledTimes(1)
    expect(place()).toBe(true)
    f.props.search = b.result
    expect(place()).toBe(false)
    await settle()
    const anchor = f.scroll.scrollTop
    read.resolve(undefined)
    await settle()
    expect(f.props.search?.route?.visit).toBe(b.visit)
    expect(f.scroll.scrollTop).toBe(anchor)
  } finally {
    read.resolve(undefined)
    await f.close()
  }
})
