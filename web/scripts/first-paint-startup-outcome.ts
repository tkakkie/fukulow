import type { captureStartupNavigation, StartupArm } from './first-paint-startup-capture.ts'
import type { StartupFault } from './first-paint-startup-fault.ts'
import { validateTreatment, type StartupProfile } from './first-paint-startup-treatment.ts'

type Navigation = Awaited<ReturnType<typeof captureStartupNavigation>>

export function scoreStartupNavigation(run: Navigation, fault: StartupFault, profile: StartupProfile, arm: StartupArm) {
  const validityFailures = validateTreatment(run, fault, profile)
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
