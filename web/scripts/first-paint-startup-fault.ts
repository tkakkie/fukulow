import { setTimeout as delay } from 'node:timers/promises'
import type { BrowserContext, Page, Route } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'

export const STARTUP_ROUTE = '**/api/v1/orgs/*/startup*'

export type StartupFault =
  | { kind: 'none' | 'abort' | 'invalid' | 'hang' }
  | { kind: 'delay'; ms: number }
  | { kind: 'status'; status: 500 | 503 }

export function parseStartupFault(raw: string | undefined): StartupFault | undefined {
  if (raw === undefined) return undefined
  if (raw === 'none' || raw === 'abort' || raw === 'invalid' || raw === 'hang') return { kind: raw }
  if (raw === 'status:500' || raw === 'status:503') return { kind: 'status', status: raw === 'status:500' ? 500 : 503 }
  const match = /^delay:(\d+)$/.exec(raw)
  if (match && Number(match[1]) <= 2_147_483_647) return { kind: 'delay', ms: Number(match[1]) }
  throw new Error('FIRST_PAINT_STARTUP_FAULT must be none, delay:<ms>, status:500, status:503, abort, invalid, or hang')
}

type Injection = {
  fault: StartupFault
  url: string
  start: number
  upstreamEnd: number | null
  delayEnd: number | null
  end: number | null
  outcome: 'pending' | 'applied' | 'released' | 'failed'
  error?: string
}

export async function installStartupFault(
  context: Pick<BrowserContext, 'route'>,
  fault: StartupFault | undefined,
) {
  let active: ReturnType<typeof beginNavigation> | undefined

  function beginNavigation() {
    const stop = new AbortController()
    const injections: Injection[] = []
    const injectedRequests = new Set<ReturnType<Route['request']>>()
    const navigation = {
      pending: Promise.resolve(),
      stop,
      injections,
      injectedRequests,
      async end() {
        if (active === navigation) active = undefined
        stop.abort()
        await navigation.pending
      },
    }
    active = navigation
    return navigation
  }

  if (fault && fault.kind !== 'none') {
    await context.route(STARTUP_ROUTE, async (route) => {
      const navigation = active
      if (!navigation || navigation.injections.length) return route.continue()

      const request = route.request()
      const injection: Injection = {
        fault, url: request.url(), start: performance.timeOrigin + performance.now(),
        upstreamEnd: null, delayEnd: null, end: null, outcome: 'pending',
      }
      navigation.injections.push(injection)
      navigation.injectedRequests.add(request)
      navigation.pending = (async () => {
        const signal = navigation.stop.signal
        try {
          injection.outcome = await applyStartupFault(route, fault, injection, signal) ? 'released' : 'applied'
        } catch (error) {
          injection.error = String(error)
          injection.outcome = 'failed'
          await route.abort('failed').catch(() => {})
        } finally {
          injection.end = performance.timeOrigin + performance.now()
        }
      })()
      await navigation.pending
    })
  }

  return { beginNavigation }
}

export async function restoreRoutedPageCache(page: Page) {
  // Playwright 1.65.1 disables HTTP caching in its own Chromium session when it enables routing.
  // Chromium combines session-level cache overrides, so a new CDP session cannot clear this flag.
  const clientPage = page as unknown as {
    _connection?: {
      toImpl?: (page: Page) => {
        delegate?: { _mainFrameSession?: { _client?: {
          send: (method: 'Network.setCacheDisabled', params: { cacheDisabled: false }) => Promise<unknown>
        } } }
      }
    }
  }
  const session = clientPage._connection?.toImpl?.(page)?.delegate?._mainFrameSession?._client
  if (!session) throw new Error('Cannot restore warm cache on the Playwright Chromium routing session')
  await session.send('Network.setCacheDisabled', { cacheDisabled: false })
}

async function applyStartupFault(route: Route, fault: StartupFault, injection: Injection, signal: AbortSignal) {
  function stopped() {
    return new Promise<void>((resolve) => {
      if (signal.aborted) resolve()
      else signal.addEventListener('abort', () => resolve(), { once: true })
    })
  }

  switch (fault.kind) {
    case 'none':
      await route.continue()
      return false
    case 'delay': {
      const upstream = route.fetch({ maxRedirects: 0, maxRetries: 0, timeout: 20_000 })
      const response = await Promise.race([upstream, stopped()])
      if (!response) {
        void upstream.then((lateResponse) => lateResponse.dispose()).catch(() => {})
        await route.abort('aborted')
        return true
      }
      try {
        injection.upstreamEnd = performance.timeOrigin + performance.now()
        await delay(fault.ms, undefined, { signal }).catch((error) => {
          if (!signal.aborted) throw error
        })
        if (signal.aborted) {
          await route.abort('aborted')
          return true
        }
        injection.delayEnd = performance.timeOrigin + performance.now()
        await route.fulfill({ response })
        return false
      } finally {
        await response.dispose()
      }
    }
    case 'status': {
      const body: components['schemas']['ErrorBody'] = {
        error: fault.status === 500 ? 'internal_error' : 'service_unavailable',
      }
      await route.fulfill({
        status: fault.status,
        json: body,
        ...(fault.status === 503 ? { headers: { 'Retry-After': '1' } } : {}),
      })
      return false
    }
    case 'abort':
      await route.abort('failed')
      return false
    case 'invalid':
      await route.fulfill({ status: 200, json: { channel_list: {} } })
      return false
    case 'hang':
      await stopped()
      await route.abort('aborted')
      return true
  }
}
