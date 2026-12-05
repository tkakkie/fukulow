import { afterEach, describe, expect, it, vi } from 'vitest'
import { observeOrganizationLatency } from './api-latency'
import { getInitialTimeline, getOrganizationMe, getStartupChannels, listStartupTimeline, listTimeline } from './api'
import { createPassiveLatency } from './passive-latency'
import { deferred } from './topic-test-helpers'

afterEach(() => vi.unstubAllGlobals())

describe('passive latency', () => {
  it('requires three recent samples strictly above 60 ms and disarms on a fast sample', () => {
    let now = 100
    const gate = createPassiveLatency(() => now)
    const add = (ms: number) => gate.observe(gate.epoch, ++now, ms)
    expect(gate.status()).toBe('unknown')
    add(61); add(100)
    expect(gate.status()).toBe('unknown')
    add(80)
    expect(gate.status()).toBe('qualified')
    add(60)
    expect(gate.status()).toBe('fast')
    add(900); add(80)
    expect(gate.status()).toBe('fast')
    add(62)
    expect(gate.status()).toBe('qualified')
    now += 15_000
    expect(gate.status()).toBe('unknown')
  })

  it('bounds stale high and low estimates through slow-to-fast and fast-to-slow switches', () => {
    let now = 0
    const gate = createPassiveLatency(() => now)
    const add = (ms: number) => gate.observe(gate.epoch, ++now, ms)
    add(80); add(80); add(80)
    // A silent switch cannot be measured until a normal read completes.
    expect(gate.status()).toBe('qualified')
    add(10)
    expect(gate.status()).toBe('fast')
    add(250); add(250)
    expect(gate.status()).toBe('fast')
    add(250)
    expect(gate.status()).toBe('qualified')
    const old = gate.epoch
    gate.reset()
    for (let i = 0; i < 3; i++) gate.observe(old, ++now, 250)
    expect(gate.status()).toBe('unknown')
  })

  it('samples same-origin normal reads at headers and excludes cache, errors, aborted, hidden and startup/speculative reads', async () => {
    let now = 0
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now)
    const site = { origin: 'https://example.test' }
    const browser = new EventTarget()
    const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' })
    const connection = new EventTarget()
    const navigator = { onLine: true, connection, serviceWorker: { controller: null as object | null } }
    vi.stubGlobal('location', site)
    vi.stubGlobal('window', browser)
    vi.stubGlobal('document', doc)
    vi.stubGlobal('navigator', navigator)
    const gate = createPassiveLatency(() => now)
    const cancel = vi.fn()
    const backoff = vi.fn()
    const stop = observeOrganizationLatency('org', gate, cancel, backoff)
    const get = (headersMs: number, options?: { status?: number; retryAfter?: string; cache?: boolean; foreign?: boolean; decodeMs?: number; abort?: AbortController }) =>
      (async (input: RequestInfo | URL) => {
        now += headersMs
        const path = String(input)
        const retryAfter = options?.retryAfter
        const res = new Response('{}', {
          status: options?.status ?? 200, headers: retryAfter === undefined ? undefined : { 'Retry-After': retryAfter },
        })
        res.json = async () => { now += options?.decodeMs ?? 0; return {} }
        Object.defineProperties(res, {
          url: { value: new URL(path, options?.foreign ? 'https://foreign.test' : site.origin).href },
          type: { value: options?.cache ? 'default' : 'basic' },
        })
        options?.abort?.abort()
        return res
      }) as typeof fetch
    try {
      for (let i = 0; i < 3; i++) {
        await getOrganizationMe('foreign-org', get(100))
        await getOrganizationMe('org', get(100, { status: 404 }))
        await getOrganizationMe('org', get(100, { foreign: true }))
        await getOrganizationMe('org', get(100, { cache: true }))
        await getStartupChannels('org', get(100))
        await getInitialTimeline('org', {}, get(100))
        await listStartupTimeline('org', 'channel', {}, get(100))
        await listTimeline('org', 'channel', {}, get(100), undefined, 'speculative')
        const abort = new AbortController()
        await getOrganizationMe('org', get(100, { abort }), abort.signal)
        doc.visibilityState = 'hidden'
        await getOrganizationMe('org', get(100))
        doc.visibilityState = 'visible'
        navigator.serviceWorker.controller = {}
        await getOrganizationMe('org', get(100))
        navigator.serviceWorker.controller = null
      }
      await getOrganizationMe('org', get(100, { status: 503 }))
      await getOrganizationMe('org', get(100, { status: 503, retryAfter: '4' }))
      expect(backoff.mock.calls).toEqual([[undefined], [4_000]])
      expect(gate.status()).toBe('unknown')
      for (let i = 0; i < 3; i++) await getOrganizationMe('org', get(80))
      expect(gate.status()).toBe('qualified')
      await getOrganizationMe('org', get(20, { decodeMs: 400 }))
      expect(gate.status()).toBe('fast')
      const pending = deferred<Response>()
      const late = getOrganizationMe('org', () => pending.promise)
      connection.dispatchEvent(new Event('change'))
      pending.resolve(await get(250)('/api/v1/orgs/org/me'))
      await late
      await getOrganizationMe('org', get(80))
      await getOrganizationMe('org', get(80))
      expect(gate.status()).toBe('unknown')
      await getOrganizationMe('org', get(80))
      expect(gate.status()).toBe('qualified')
      browser.dispatchEvent(new Event('offline'))
      expect(gate.status()).toBe('unknown')
      expect(cancel).toHaveBeenCalledTimes(2)
    } finally {
      stop()
      clock.mockRestore()
    }
  })
})
