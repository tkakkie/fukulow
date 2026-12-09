import { expect, it } from 'vitest'
import { profileMatches, STARTUP_THROTTLE, treatmentFailures, warmCacheConfirmed } from './first-paint-startup-treatment.ts'
import type { ProxyEvidence, ProxyRequest } from './first-paint-startup-fault.ts'

const delay = { kind: 'delay', ms: 9_000 } as const
const path = '/api/v1/orgs/a/startup'
const proxy: ProxyRequest = { path, method: 'GET', upgrade: false, startAt: 200, upstreamMs: 1_300,
  headersAt: null, bodyEndAt: null, endAt: 10_200, proxyMs: 10_000, status: null, outcome: 'client-abort', error: null }

it('requires JS, CSS and wasm from Resource Timing on every navigation', () => {
  const assets = ['js', 'css', 'wasm'].map((ext) => ({ path: `/assets/entry.${ext}`, transferSize: 0, decodedBodySize: 1 }))
  expect(warmCacheConfirmed(assets, true)).toBe(true)
  expect(warmCacheConfirmed(assets.slice(0, 2), true)).toBe(false)
  expect(warmCacheConfirmed([...assets, { ...assets[0], transferSize: 1 }], true)).toBe(false)
  expect(warmCacheConfirmed([...assets, { ...assets[0], decodedBodySize: 0 }], true)).toBe(false)
  expect(profileMatches('throttled', STARTUP_THROTTLE)).toBe(true)
  expect(profileMatches('throttled', { ...STARTUP_THROTTLE, uploadThroughput: 0 })).toBe(false)
})

it('uses proxy evidence for voids even when fallback is absent, failing or never reaches the Timeline', () => {
  const evidence: ProxyEvidence = {
    proxyRequests: [proxy, { ...proxy, path: '/api/v1/orgs/a/channels', status: 500, outcome: 'response' }],
    injections: [{ fault: delay, requestIndex: 0, outcome: 'applied', delayEndAt: null, heldMs: 8_700 }],
    transportErrors: [], heldRequests: 0,
  }
  expect(treatmentFailures(evidence, delay)).toEqual([])
  expect(treatmentFailures({ ...evidence, proxyRequests: [proxy] }, delay)).toEqual([])
  expect(treatmentFailures(evidence, { kind: 'none' })).toEqual(['unexpected_injection'])
  expect(treatmentFailures({ ...evidence, heldRequests: 1 }, delay)).toEqual(['proxy_held_request'])
  expect(treatmentFailures({ ...evidence, transportErrors: ['socket reset'] }, delay)).toEqual(['browser_proxy_transport'])
  expect(treatmentFailures({ ...evidence, injections: [] }, delay)).toEqual(['fault_not_applied'])
})


it('treats absent Startup as a product outcome and detects wrong treatment or unreachable upstream', () => {
  const empty: ProxyEvidence = { proxyRequests: [], injections: [], heldRequests: 0, transportErrors: [] }
  expect(treatmentFailures(empty, delay)).toEqual([])
  const injection = { fault: delay, requestIndex: 0, outcome: 'applied', delayEndAt: null, heldMs: 8_700 } as const
  const evidence = { ...empty, proxyRequests: [proxy], injections: [injection] }
  expect(treatmentFailures({ ...evidence, injections: [injection, injection] }, delay)).toEqual(['fault_not_applied'])
  expect(treatmentFailures({ ...evidence, injections: [{ ...injection, fault: { kind: 'reset' } }] }, delay)).toEqual(['fault_not_applied'])
  expect(treatmentFailures({ ...evidence, injections: [{ ...injection, requestIndex: 1 }] }, delay)).toEqual(['fault_not_applied'])
  expect(treatmentFailures({ ...empty, proxyRequests: [{ ...proxy, outcome: 'error' }] }, { kind: 'none' })).toEqual(['proxy_error'])
})

it('accepts an L cancellation under treatment and rejects a combined Startup or missing T treatment', () => {
  const evidence: ProxyEvidence = {
    proxyRequests: [{ ...proxy, path: `${path}?timeline=false` }],
    injections: [{ fault: delay, requestIndex: 0, outcome: 'applied', delayEndAt: null, heldMs: 950 }],
    transportErrors: [], heldRequests: 0,
  }
  expect(treatmentFailures(evidence, delay, 'list')).toEqual([])
  expect(treatmentFailures({ ...evidence, proxyRequests: [proxy] }, delay, 'list')).toEqual(['fault_not_applied'])
  expect(treatmentFailures({ ...evidence, proxyRequests: [], injections: [] }, { kind: 'hang' }, 'timeline')).toEqual(['fault_not_applied'])
})
