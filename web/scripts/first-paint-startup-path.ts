import type { ProxyRequest } from './first-paint-startup-fault.ts'

export const STARTUP_PATH_TAKEN = [
  'startup', 'fallback-after-deadline', 'fallback-after-error', 'fallback-after-startup',
  'no-fallback:deadline', 'no-fallback:error', 'no-fallback:no-startup',
  'startup-pending-at-cap', 'startup-pending-at-timeline',
] as const
export type StartupPath = typeof STARTUP_PATH_TAKEN[number]

export type StartupFetch = {
  path: string
  startMs: number
  headersMs: number | null
  status: number | null
  bodyEndMs: number | null
  bodyValid: boolean | null
  signalAborted: boolean
  signalAbortedAtMs: number | null
  rejectedAtMs: number | null
  rejectionPhase: 'before-headers' | 'after-headers' | null
  signalAbortedOnRejection: boolean | null
}

export type BrowserRead = {
  startMs: number
  endMs: number | null
  status: number | null
  failure: string | null
}

export function classifyStartupPath({
  read, proxy, fetch, fallback, cutoffMs, timeOrigin, reachedTimeline,
}: {
  read?: BrowserRead
  proxy?: ProxyRequest
  fetch?: StartupFetch
  fallback: boolean
  cutoffMs: number
  timeOrigin: number
  reachedTimeline: boolean
}): StartupPath {
  if (!read && !proxy && !fetch) return 'no-fallback:no-startup'
  const beforeCutoff = (ms: number | null | undefined) => ms != null && ms <= cutoffMs
  if (fetch?.signalAborted && beforeCutoff(fetch.signalAbortedAtMs)) return fallback ? 'fallback-after-deadline' : 'no-fallback:deadline'

  const proxyEnded = beforeCutoff(proxy?.endAt == null ? null : proxy.endAt - timeOrigin)
  const status = beforeCutoff(fetch?.headersMs) ? fetch?.status : read?.status ??
    (beforeCutoff(proxy?.headersAt == null ? null : proxy.headersAt - timeOrigin) ? proxy?.status : null)
  const bodyEnded = beforeCutoff(fetch?.bodyEndMs)
  if ((status != null && status !== 200) || beforeCutoff(fetch?.rejectedAtMs) ||
      (bodyEnded && !fetch?.bodyValid) || (beforeCutoff(read?.endMs) && read?.failure) ||
      (proxyEnded && proxy?.outcome === 'reset')) {
    return fallback ? 'fallback-after-error' : 'no-fallback:error'
  }
  if (status === 200 && bodyEnded) return fallback ? 'fallback-after-startup' : 'startup'
  return reachedTimeline ? 'startup-pending-at-timeline' : 'startup-pending-at-cap'
}
