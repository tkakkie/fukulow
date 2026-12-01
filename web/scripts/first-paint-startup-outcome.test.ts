import { expect, it } from 'vitest'
import type { captureStartupNavigation } from './first-paint-startup-capture.ts'
import type { ProxyRequest } from './first-paint-startup-fault.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'

type Navigation = Awaited<ReturnType<typeof captureStartupNavigation>>
const cached = ['js', 'css', 'wasm'].map((ext) => ({ path: `/assets/app.${ext}`, transferSize: 0, decodedBodySize: 1 }))

function classify(fields: Partial<Navigation>, hang = false) {
  return scoreStartupNavigation({
    startupPath: 'no-fallback:no-startup', documentStatus: 200, navigationError: null,
    assets: cached, reachedTimeline: false, apiRequestCountBeforeTimelineOrCap: 0, screenStates: [],
    appliedProfile: null, proxyRequests: [], transportErrors: [], heldRequests: 0, injections: [],
    ...fields,
  } as Navigation, { kind: hang ? 'hang' : 'none' }, 'unthrottled', 'A')
}

function response(path: string, status: number): ProxyRequest {
  return { path, status, method: 'GET', upgrade: false, startAt: 0, upstreamMs: 3,
    headersAt: 2, bodyEndAt: 3, endAt: 3, proxyMs: 3, outcome: 'response', error: null }
}

it('voids any observed cold or empty asset entry even when the app never booted', () => {
  for (const fields of [{ transferSize: 1 }, { decodedBodySize: 0 }]) {
    expect(classify({ assets: [{ ...cached[0], ...fields }], documentStatus: 500 }).validityFailures)
      .toEqual(['warm_asset_cache_unconfirmed'])
  }
})

it('requires all asset kinds only for a 200 document that booted', () => {
  for (const assets of [[], cached.slice(0, 2)]) {
    expect(classify({ assets, apiRequestCountBeforeTimelineOrCap: 1 }).validityFailures)
      .toEqual(['warm_asset_cache_unconfirmed'])
    expect(classify({ assets, reachedTimeline: true }).validityFailures).toEqual(['warm_asset_cache_unconfirmed'])
    expect(classify({ assets, documentStatus: 200 }).validityFailures).toEqual([])
    expect(classify({ assets, documentStatus: 500, apiRequestCountBeforeTimelineOrCap: 1 }).validityFailures).toEqual([])
  }
})

it.each([['/', 500], ['/assets/app.js', 503]])('reports clean server HTTP status on %s as a product outcome', (path, status) => {
  expect(classify({ assets: [], documentStatus: path === '/' ? status : 200, proxyRequests: [response(path, status)] }))
    .toEqual({ validityFailures: [], productOutcomes: ['startup-not-sent', 'never-reached', `HTTP ${status} ${path}`] })
})

it('applies a harness void ahead of a simultaneous server and reach product outcome', () => {
  expect(classify({ assets: [{ ...cached[0], transferSize: 2 }], documentStatus: 500, proxyRequests: [response('/', 500)] }))
    .toEqual({ validityFailures: ['warm_asset_cache_unconfirmed'], productOutcomes: [] })
})

it('counts zero injections when an app in a fault cell never sends Startup', () => {
  expect(classify({}, true)).toEqual({ validityFailures: [], productOutcomes: ['startup-not-sent', 'never-reached'] })
})

it('records error and sign-in screens and fallback/server failures as product outcomes', () => {
  const screenStates = [{ state: 'error', startMs: 0, durationMs: 1 }, { state: 'signed-out', startMs: 1, durationMs: 1 }] as const
  expect(classify({ screenStates: [...screenStates], startupPath: 'no-fallback:error',
    proxyRequests: [response('/api/v1/orgs/a/me', 503), response('/api/v1/orgs/a/startup', 500),
      response('/api/v1/orgs/a/channels', 500)] })).toEqual({
    validityFailures: [], productOutcomes: ['startup-no-fallback', 'never-reached', 'error', 'signed-out',
      'HTTP 503 /api/v1/orgs/a/me', 'HTTP 500 /api/v1/orgs/a/startup', 'HTTP 500 /api/v1/orgs/a/channels'],
  })
})

it('voids a CDP profile mismatch independently of product behavior', () => {
  expect(scoreStartupNavigation({ ...classify({}), assets: cached, documentStatus: null, appliedProfile: null,
    proxyRequests: [], transportErrors: [], heldRequests: 0, injections: [], navigationError: null } as unknown as Navigation,
  { kind: 'none' }, 'throttled', 'A').validityFailures).toEqual(['cdp_profile_mismatch'])
})
