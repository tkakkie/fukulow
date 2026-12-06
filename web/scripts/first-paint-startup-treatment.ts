import { matchesFaultTarget, type ProxyEvidence, type StartupFault, type StartupFaultMode, type StartupFaultTarget } from './first-paint-startup-fault.ts'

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

export function treatmentFailures(evidence: ProxyEvidence, fault: StartupFault, target: StartupFaultTarget = 'startup',
  mode: StartupFaultMode = 'first-only'): HarnessFailure[] {
  const failures: HarnessFailure[] = []
  if (fault.kind === 'none') {
    if (evidence.injections.length !== 0) failures.push('unexpected_injection')
  } else {
    const matching = evidence.proxyRequests.flatMap(({ path, method }, index) => matchesFaultTarget(target, path, method) ? [index] : [])
    const expected = mode === 'all-matching-T' ? matching : matching.slice(0, 1)
    if ((!expected.length && target !== 'startup') || evidence.injections.length !== expected.length ||
        evidence.injections.some((injection, i) => {
          const request = evidence.proxyRequests[expected[i]]
          if (!request || injection.requestIndex !== expected[i] || !sameFault(injection.fault, fault)) return true
          if (fault.kind === 'hang') return injection.outcome !== 'released' ||
            !['client-abort', 'released'].includes(request.outcome) || request.headersAt !== null || request.bodyEndAt !== null ||
            (request.transfer !== undefined && (request.transfer.upstreamDispatchAt !== null ||
              request.transfer.upstreamCompleteAt !== null || request.transfer.upstreamBodyBytes !== 0 ||
              request.transfer.downstreamBodyBytes !== 0))
          if (injection.outcome !== 'applied') return true
          if (fault.kind === 'delay') {
            if (!['response', 'client-abort', 'released'].includes(request.outcome)) return true
            if (request.headersAt === null) return request.outcome === 'response' || injection.delayEndAt !== null
            return request.upstreamMs === null || injection.delayEndAt === null || request.headersAt < injection.delayEndAt ||
              injection.heldMs === null || injection.heldMs < fault.ms - 1 ||
              (request.transfer !== undefined && (request.transfer.upstreamCompleteAt === null ||
                injection.delayEndAt - request.transfer.upstreamCompleteAt < fault.ms - 1 ||
                (request.outcome === 'response' && request.transfer.upstreamBodyBytes !== request.transfer.downstreamBodyBytes)))
          }
          if (fault.kind === 'reset') return request.outcome !== 'reset'
          if (fault.kind === 'status') return request.status !== fault.status
          return request.status !== 200
        })) failures.push('fault_not_applied')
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

export function validateTreatment(run: NavigationTreatment, fault: StartupFault, profile: StartupProfile, target?: StartupFaultTarget, mode?: StartupFaultMode): HarnessFailure[] {
  const failures = treatmentFailures(run, fault, target, mode)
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
