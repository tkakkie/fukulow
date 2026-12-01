import { expect, it } from 'vitest'
import { classifyStartupPath, type StartupFetch } from './first-paint-startup-path.ts'

const startup: StartupFetch = {
  path: '/api/v1/orgs/a/startup', startMs: 100, headersMs: 9_800, status: 200, bodyEndMs: 9_900,
  bodyValid: true, signalAborted: false, signalAbortedAtMs: null, rejectedAtMs: null, rejectionPhase: null, signalAbortedOnRejection: null,
}
const input = { cutoffMs: 20_000, timeOrigin: 0, fallback: false, reachedTimeline: false }

it('classifies D4 from observed response or deadline, even when no fallback read follows', () => {
  expect(classifyStartupPath({ ...input, fetch: startup })).toBe('startup')
  const bodyAbort: StartupFetch = { ...startup, bodyEndMs: null, bodyValid: null, signalAborted: true, signalAbortedAtMs: 10_100,
    rejectedAtMs: 10_101, rejectionPhase: 'after-headers', signalAbortedOnRejection: true }
  expect(classifyStartupPath({ ...input, fetch: bodyAbort, fallback: true })).toBe('fallback-after-deadline')
  expect(classifyStartupPath({ ...input, fetch: bodyAbort })).toBe('no-fallback:deadline')
  expect(classifyStartupPath({ ...input, fetch: { ...bodyAbort, headersMs: null, status: null,
    rejectionPhase: 'before-headers' }, fallback: true })).toBe('fallback-after-deadline')
})

it.each([
  { ...startup, status: 503 },
  { ...startup, bodyValid: false },
  { ...startup, headersMs: null, status: null, bodyEndMs: null, rejectedAtMs: 500 },
])('classifies a server, body or network error by whether fallback follows', (fetch) => {
  expect(classifyStartupPath({ ...input, fetch, fallback: true })).toBe('fallback-after-error')
  expect(classifyStartupPath({ ...input, fetch })).toBe('no-fallback:error')
})

it('records no-startup even when the product issues fallback by itself', () => {
  expect(classifyStartupPath({ ...input, fallback: true })).toBe('no-fallback:no-startup')
})

it('has a product path for fallback after a valid non-aborted Startup response', () => {
  expect(classifyStartupPath({ ...input, fetch: startup, fallback: true })).toBe('fallback-after-startup')
})
