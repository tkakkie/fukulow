import type { BrowserContext, Page, Route } from '@playwright/test'
import { describe, expect, it, vi } from 'vitest'
import { startupCaptureConfig } from './first-paint-startup-cells.ts'
import { installStartupFault, parseStartupFault, restoreRoutedPageCache, STARTUP_ROUTE } from './first-paint-startup-fault.ts'

function stubRoute() {
  return {
    request: vi.fn(() => ({ url: () => 'https://example.test/api/v1/orgs/a/startup?channel=b' })),
    fetch: vi.fn(),
    fulfill: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    continue: vi.fn(async () => {}),
  }
}

async function fixture(value: string | undefined) {
  let handler: (route: Route) => Promise<void>
  const route = vi.fn(async (_pattern, callback: typeof handler) => {
    handler = callback
    return {} as Awaited<ReturnType<BrowserContext['route']>>
  })
  const context: Pick<BrowserContext, 'route'> = { route }
  const controller = await installStartupFault(context, parseStartupFault(value))
  return {
    ...controller, route,
    dispatch: (request: ReturnType<typeof stubRoute>) => handler(request as unknown as Route),
  }
}

describe('first-paint startup fault', () => {
  it('leaves the legacy measurement and report branch selected when unset', async () => {
    expect(startupCaptureConfig({ FIRST_PAINT_SCENARIO: 'switch-back' })).toBeUndefined()
    expect((await fixture(undefined)).route).not.toHaveBeenCalled()
  })

  it('opts into capture without intercepting requests for an explicit none control', async () => {
    expect(startupCaptureConfig({ FIRST_PAINT_STARTUP_FAULT: 'none' })?.fault).toEqual({ kind: 'none' })
    const { route, beginNavigation } = await fixture('none')
    const navigation = beginNavigation()
    await navigation.end()
    expect(route).not.toHaveBeenCalled()
    expect(navigation.injections).toEqual([])
  })

  it('restores caching on the Playwright routing session and rejects an unknown session layout', async () => {
    const send = vi.fn(async () => {})
    const toImpl = vi.fn(() => ({ delegate: { _mainFrameSession: { _client: { send } } } }))
    const page = { _connection: { toImpl } } as unknown as Page
    await restoreRoutedPageCache(page)
    expect(toImpl).toHaveBeenCalledWith(page)
    expect(send).toHaveBeenCalledExactlyOnceWith('Network.setCacheDisabled', { cacheDisabled: false })
    await expect(restoreRoutedPageCache({} as Page)).rejects.toThrow('routing session')
  })

  it.each(['delay:-5', 'delay:1.2', 'delay:99999999999', 'status:404', ''])('rejects %j', (fault) => {
    expect(() => parseStartupFault(fault)).toThrow('FIRST_PAINT_STARTUP_FAULT')
  })

  it('delays the real response by the selected duration after it arrives', async () => {
    const { beginNavigation, dispatch } = await fixture('delay:20')
    const navigation = beginNavigation()
    const upstream = { dispose: vi.fn(async () => {}) }
    const request = stubRoute()
    let reply = (_response: typeof upstream) => {}
    request.fetch.mockReturnValue(new Promise((resolve) => { reply = resolve }))
    let deliveredAt = 0
    request.fulfill.mockImplementation(async () => { deliveredAt = performance.now() })
    const intercepted = dispatch(request)
    expect(request.fetch).toHaveBeenCalledOnce()
    expect(request.fulfill).not.toHaveBeenCalled()
    const responseAt = performance.now()
    reply(upstream)
    await intercepted
    expect(deliveredAt - responseAt).toBeGreaterThanOrEqual(19)
    expect(request.fulfill).toHaveBeenCalledWith({ response: upstream })
    expect(upstream.dispose).toHaveBeenCalledOnce()
    await navigation.end()
    expect(navigation.injections[0]).toMatchObject({
      fault: { kind: 'delay', ms: 20 }, upstreamEnd: expect.any(Number), delayEnd: expect.any(Number), outcome: 'applied',
    })
  })

  it('releases a delayed route at navigation end even while upstream is pending', async () => {
    const { beginNavigation, dispatch } = await fixture('delay:20')
    const navigation = beginNavigation()
    const request = stubRoute()
    request.fetch.mockReturnValue(new Promise(() => {}))
    const intercepted = dispatch(request)
    await navigation.end()
    await intercepted
    expect(request.abort).toHaveBeenCalledWith('aborted')
    expect(navigation.injections[0].outcome).toBe('released')
  })

  it.each([
    ['status:500', { status: 500, json: { error: 'internal_error' } }],
    ['status:503', { status: 503, json: { error: 'service_unavailable' }, headers: { 'Retry-After': '1' } }],
    ['invalid', { status: 200, json: { channel_list: {} } }],
  ])('fulfills %s with the registered response', async (fault, response) => {
    const { beginNavigation, dispatch } = await fixture(fault)
    const navigation = beginNavigation()
    const request = stubRoute()
    await dispatch(request)
    await navigation.end()
    expect(request.fulfill).toHaveBeenCalledWith(response)
    expect(request.fetch).not.toHaveBeenCalled()
    expect(navigation.injections[0].outcome).toBe('applied')
  })

  it('aborts with a network failure', async () => {
    const { beginNavigation, dispatch } = await fixture('abort')
    const navigation = beginNavigation()
    const request = stubRoute()
    await dispatch(request)
    await navigation.end()
    expect(request.abort).toHaveBeenCalledWith('failed')
    expect(navigation.injections[0].outcome).toBe('applied')
  })

  it('holds the first startup only, releases it at navigation end, and resets on the next navigation', async () => {
    const { beginNavigation, dispatch, route } = await fixture('hang')
    expect(route).toHaveBeenCalledExactlyOnceWith(STARTUP_ROUTE, expect.any(Function))
    const before = stubRoute()
    await dispatch(before)
    expect(before.continue).toHaveBeenCalledOnce()
    for (let i = 0; i < 2; i++) {
      const navigation = beginNavigation()
      const first = stubRoute()
      const second = stubRoute()
      const intercepted = dispatch(first)
      await dispatch(second)
      expect(second.continue).toHaveBeenCalledOnce()
      expect(first.abort).not.toHaveBeenCalled()
      expect(first.continue).not.toHaveBeenCalled()
      expect(first.fulfill).not.toHaveBeenCalled()
      expect(navigation.injections).toEqual([expect.objectContaining({ fault: { kind: 'hang' }, outcome: 'pending' })])
      await navigation.end()
      await intercepted
      expect(first.abort).toHaveBeenCalledWith('aborted')
      expect(navigation.injections[0]).toMatchObject({ outcome: 'released', end: expect.any(Number) })
    }
  })
})
