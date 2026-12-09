import { expect, it } from 'vitest'
import { installFirstPaintProbe } from './first-paint-probe.ts'
import { classifyStartupPath, type StartupFetch } from './first-paint-startup-path.ts'
import { withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'

const path = '/api/v1/orgs/org-123/startup'
const options = { expectedOrg: 'org-123', expectedChannel: 'channel-123', notifyStartupTimeline: true }
function install(win: Record<string, unknown>) {
  const records: StartupFetch[] = []
  win.__fpStartupRead = async (index: number, observed: StartupFetch) => { records[index] = structuredClone(observed) }
  installFirstPaintProbe(options)
  return () => records[0]
}

it('sees an AbortSignal fire after JSON resolved and classifies fallback after the deadline', async () => {
  await withScenarioProbeGlobals('/', async ({ win }) => {
    win.fetch = async () => Response.json({ channel_list: { channels: [] } })
    const observed = install(win)
    const controller = new AbortController()
    const response = await (win.fetch as typeof fetch)(path, { signal: controller.signal })
    await response.json()
    expect(observed()).toMatchObject({ bodyValid: true, signalAbortedAtMs: null, rejectionPhase: null })
    controller.abort()
    await (win.fetch as typeof fetch)('/api/v1/orgs/org-123/channels')
    const probe = observed()
    expect(probe.signalAborted).toBe(true)
    expect(probe.signalAbortedAtMs).toBeGreaterThanOrEqual(probe.bodyEndMs!)
    expect(classifyStartupPath({ fetch: probe, cutoffMs: performance.now(), fallback: true, timeOrigin: 0, reachedTimeline: true }))
      .toBe('fallback-after-deadline')
  })
})

it.each(['before-headers', 'after-headers'] as const)('records signal state when Startup rejects %s', async (phase) => {
  await withScenarioProbeGlobals('/', async ({ win }) => {
    const controller = new AbortController()
    win.fetch = async () => {
      if (phase === 'before-headers') {
        controller.abort()
        throw new Error('aborted before headers')
      }
      const response = Response.json({})
      response.json = async () => {
        controller.abort()
        throw new Error('aborted during JSON')
      }
      return response
    }
    const observed = install(win)
    const fetch = (win.fetch as typeof globalThis.fetch)(path, { signal: controller.signal })
    await expect(fetch.then((response) => response.json())).rejects.toThrow('aborted')
    expect(observed()).toMatchObject({ rejectionPhase: phase, signalAbortedOnRejection: true, signalAbortedAtMs: expect.any(Number) })
  })
})

it('records malformed Startup bodies without a transport error', async () => {
  await withScenarioProbeGlobals('/', async ({ win }) => {
    win.fetch = async () => Response.json({ channel_list: { channels: [{ unread_count: 1 }] } })
    const observed = install(win)
    await (await (win.fetch as typeof fetch)(path)).json()
    expect(observed()).toMatchObject({ status: 200, bodyValid: false, signalAbortedAtMs: null, rejectionPhase: null })
  })
})
