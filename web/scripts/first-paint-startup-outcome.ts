import type { captureStartupNavigation, StartupArm } from './first-paint-startup-capture.ts'
import type { StartupFault, StartupFaultMode, StartupFaultTarget } from './first-paint-startup-fault.ts'
import { validateTreatment, type StartupProfile } from './first-paint-startup-treatment.ts'

import { isStagedArm } from './first-paint-startup-plan.ts'
import { isInitialTimelineRequest } from './first-paint-startup-fault.ts'
import { observationConfirmed } from './first-paint-startup-observation.ts'
import { parallelInitialReads } from './first-paint-startup-criteria.ts'

type Navigation = Awaited<ReturnType<typeof captureStartupNavigation>>

export function scoreStartupNavigation(run: Navigation, fault: StartupFault, profile: StartupProfile, arm: StartupArm, target?: StartupFaultTarget, faultMode?: StartupFaultMode) {
  const validityFailures = validateTreatment(run, fault, profile, target, faultMode)
  if (target && (!run.observation || !observationConfirmed(run.observation, arm) ||
      (isStagedArm(arm) && fault.kind === 'none' && !parallelInitialReads(run.observation)))) {
    validityFailures.push('startup_observation_unconfirmed')
  }
  if (target === 'timeline' && run.observation) {
    const { cutoffMs, requests } = run.observation
    const missing = run.proxyRequests.some((proxy, index) => {
      if (!isInitialTimelineRequest(proxy.path, proxy.method) || proxy.startAt > run.timeOrigin + cutoffMs) return false
      const observed = requests.find(({ proxyRequestIndex }) => proxyRequestIndex === index)
      if (!observed) return true
      if (proxy.outcome !== 'client-abort') return false
      return observed.abortedMs === null || proxy.endAt === null ||
        run.timeOrigin + observed.abortedMs < proxy.startAt - 5 || run.timeOrigin + observed.abortedMs > proxy.endAt + 5
    })
    if (missing && !validityFailures.includes('startup_observation_unconfirmed')) validityFailures.push('startup_observation_unconfirmed')
  }
  const productOutcomes: string[] = []
  if (validityFailures.length) return { validityFailures, productOutcomes }

  if (arm === 'A' && run.startupPath === 'no-fallback:no-startup') productOutcomes.push('startup-not-sent')
  if (arm === 'A' && run.startupPath.startsWith('no-fallback:') && run.startupPath !== 'no-fallback:no-startup') {
    productOutcomes.push('startup-no-fallback')
  }
  if (run.startupPath === 'startup-pending-at-cap') productOutcomes.push('startup-pending-at-cap')
  if (!run.reachedTimeline) productOutcomes.push('never-reached')
  for (const state of ['error', 'signed-out']) {
    if (run.screenStates.some((screen) => screen.state === state)) productOutcomes.push(state)
  }
  for (const { path, status, method, upgrade } of run.proxyRequests) {
    if (upgrade || status === null || (status >= 200 && status < 300)) continue
    // The initial HTML can be served through any of the tested SPA routes.
    if (method === 'GET' || path.startsWith('/api/')) productOutcomes.push(`HTTP ${status} ${path}`)
  }
  return { validityFailures, productOutcomes }
}
