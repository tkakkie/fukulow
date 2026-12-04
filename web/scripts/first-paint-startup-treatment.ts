import { matchesFaultTarget, type ProxyEvidence, type StartupFault, type StartupFaultTarget } from './first-paint-startup-fault.ts'

export const STARTUP_PATHS = ['/', '/o/:org/c/:channel'] as const
export const STARTUP_PROFILES = ['unthrottled', 'throttled'] as const
export const STARTUP_THROTTLE = { offline: false, latency: 150, downloadThroughput: 200_000, uploadThroughput: 93_750 }
export type StartupProfile = typeof STARTUP_PROFILES[number]
export type AppliedProfile = typeof STARTUP_THROTTLE | null

export type AssetTiming = { path: string; transferSize: number; decodedBodySize: number }

export function warmCacheConfirmed(assets: AssetTiming[], requireAllKinds: boolean) {
  const appAssets = assets.filter(({ path }) => /^\/assets\/.*\.(js|css|wasm)$/.test(path))
  return appAssets.every(({ transferSize, decodedBodySize }) => transferSize === 0 && decodedBodySize > 0) &&
    (!requireAllKinds || ['.js', '.css', '.wasm'].every((ext) => appAssets.some(({ path }) => path.endsWith(ext))))
}

export function profileMatches(expected: StartupProfile, applied: AppliedProfile) {
  return expected === 'unthrottled' ? applied === null : applied !== null &&
    Object.entries(STARTUP_THROTTLE).every(([key, value]) => applied[key as keyof AppliedProfile] === value)
}

export const HARNESS_FAILURES = [
  'unexpected_injection', 'fault_not_applied', 'proxy_error', 'proxy_held_request',
  'browser_proxy_transport', 'warm_asset_cache_unconfirmed', 'cdp_profile_mismatch',
  'capture_failed', 'startup_observation_unconfirmed',
] as const
export type HarnessFailure = typeof HARNESS_FAILURES[number]

export function sameFault(left: StartupFault, right: StartupFault) {
  return left.kind === right.kind &&
    (left.kind !== 'delay' || (right.kind === 'delay' && left.ms === right.ms)) &&
    (left.kind !== 'status' || (right.kind === 'status' && left.status === right.status))
}

export function treatmentFailures(evidence: ProxyEvidence, fault: StartupFault, target: StartupFaultTarget = 'startup'): HarnessFailure[] {
  const failures: HarnessFailure[] = []
  const [injection] = evidence.injections
  if (fault.kind === 'none') {
    if (evidence.injections.length !== 0) failures.push('unexpected_injection')
  } else {
    const first = evidence.proxyRequests.findIndex(({ path, method }) => matchesFaultTarget(target, path, method))
    const request = evidence.proxyRequests[first]
    const outcome = fault.kind === 'hang' ? 'released' : 'applied'
    if ((target !== 'startup' || first >= 0 || evidence.injections.length !== 0) && (evidence.injections.length !== 1 || !injection || !sameFault(injection.fault, fault) ||
        injection.outcome !== outcome || injection.requestIndex !== first || !request ||
        (fault.kind === 'delay' && request.outcome !== 'client-abort' && request.outcome !== 'released' &&
          (request.upstreamMs === null || injection.delayEndAt === null || injection.heldMs === null || injection.heldMs < fault.ms - 1)) ||
        (fault.kind === 'reset' && request.outcome !== 'reset') ||
        (fault.kind === 'hang' && request.outcome !== 'client-abort' && request.outcome !== 'released') ||
        (fault.kind === 'status' && request.status !== fault.status) ||
        (fault.kind === 'invalid' && request.status !== 200))) failures.push('fault_not_applied')
  }
  if (evidence.proxyRequests.some(({ outcome }) => outcome === 'error')) failures.push('proxy_error')
  if (evidence.heldRequests) failures.push('proxy_held_request')
  if (evidence.transportErrors.length) failures.push('browser_proxy_transport')
  return failures
}

export type NavigationTreatment = ProxyEvidence & {
  assets: AssetTiming[]
  documentStatus: number | null
  apiRequestCountBeforeTimelineOrCap: number
  reachedTimeline: boolean
  appliedProfile: AppliedProfile
  navigationError: string | null
}

export function validateTreatment(run: NavigationTreatment, fault: StartupFault, profile: StartupProfile, target?: StartupFaultTarget): HarnessFailure[] {
  const failures = treatmentFailures(run, fault, target)
  const booted = run.reachedTimeline || run.apiRequestCountBeforeTimelineOrCap > 0
  if (!warmCacheConfirmed(run.assets, run.documentStatus === 200 && booted)) {
    failures.push('warm_asset_cache_unconfirmed')
  }
  if (!profileMatches(profile, run.appliedProfile)) failures.push('cdp_profile_mismatch')
  if (run.navigationError !== null && run.documentStatus === null && !failures.includes('browser_proxy_transport')) {
    failures.push('browser_proxy_transport')
  }
  return failures
}
