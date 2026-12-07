import { isInitialTimelineRequest, isListRequest } from './first-paint-startup-fault.ts'
import { isStagedArm, type StartupArm } from './first-paint-startup-plan.ts'
import type { TimelineMark, TimelineTag } from './first-paint-startup-timeline-evidence.ts'

export const STARTUP_FOLLOWUP_MS = 12_000
export const CHANNEL_READ_MARK = 'fukulow:read:channels'
export const STARTUP_SOCKET_READY = 'fukulow:startup:socket-ready'
export const STARTUP_LIST_VISIBLE = 'fukulow:startup:list-visible'
export const STARTUP_LIST_SUPERSEDED = 'fukulow:startup:list-superseded'
export const STARTUP_TIMELINE_REREAD = 'fukulow:startup:timeline-reread'
const WIRE_READY = 'first-paint:activity-ready'
const DOM_LIST = 'first-paint:channel-list-visible'

export type StartupMark = { name: string; atMs: number; id: string | null; reasons: string[]; timeline?: TimelineMark }
export type ObservedRead = {
  path: string
  startMs: number
  headersMs: number | null
  endMs: number | null
  readId: string | null
  abortedMs: number | null
  timeline?: TimelineTag | null
  proxyRequestIndex?: number | null
  status?: number | null
  failedMs?: number | null
  failure?: string | null
}

export const isChannelsRead = (path: string) =>
  /^\/api\/v1\/orgs\/[^/]+\/channels(?:\?|$)/.test(path) && new URL(path, 'https://localhost').searchParams.get('archived') !== 'true'

export function listAndTimelineRead(path: string, method: string) {
  return method === 'GET' &&
    /^\/api\/v1\/orgs\/[^/]+\/(?:startup|initial-timeline|channels(?:\/[^/]+\/timeline)?)(?:\?|$)/.test(path)
}

export const readinessRead = (path: string) => /^\/api\/v1\/orgs\/[^/]+\/me$/.test(path)

export function startupObservationScript(arm: StartupArm) {
  return `(${installObservation.toString()})(${JSON.stringify(!isStagedArm(arm))}, ${JSON.stringify(DOM_LIST)})`
}

function installObservation(historical: boolean, listMark: string) {
  if (window !== window.top) return
  const scope = window as unknown as { __fpStartupMarks: (marks: StartupMark[]) => Promise<void> }
  new PerformanceObserver((list) => {
    const marks = (list.getEntries() as PerformanceMark[]).flatMap(({ name, startTime, detail }) =>
      name.startsWith('fukulow:startup:') || name === 'fukulow:read:channels' || name.startsWith('first-paint:')
        ? [{ name, atMs: startTime, id: detail?.id ?? null, reasons: detail?.reasons ?? [],
            ...(typeof detail?.requestId === 'string' ? { timeline: {
              requestId: detail.requestId, endpoint: detail.endpoint, attempt: detail.attempt, reason: detail.reason,
              ...(detail.outcome === undefined ? {} : { outcome: detail.outcome }),
              ...(detail.settled === undefined ? {} : { settled: detail.settled }),
            } } : {}) }] : [])
    if (marks.length) void scope.__fpStartupMarks(marks).catch(() => {})
  }).observe({ type: 'mark', buffered: true })

  if (!historical) return
  const sample = setInterval(() => {
    const row = [...document.querySelectorAll('.channel-list__item[data-channel-id]')].find((element) =>
      element.checkVisibility({ opacityProperty: true, visibilityProperty: true }))
    if (row) {
      performance.mark(listMark)
      clearInterval(sample)
    }
  }, 50)
}

export function startupObservation(arm: StartupArm, cutoffMs: number, marks: StartupMark[], reads: ObservedRead[], wasmInitResolvedMs: number | null = null) {
  const timelyMarks = marks.filter(({ atMs }) => atMs <= cutoffMs)
  const at = (name: string) => timelyMarks.find((mark) => mark.name === name)?.atMs ?? null
  const listVisibleMs = at(isStagedArm(arm) ? STARTUP_LIST_VISIBLE : DOM_LIST)
  const socketReadyMs = (isStagedArm(arm) ? at(STARTUP_SOCKET_READY) : null) ?? at(WIRE_READY)
  const byId = new Map(timelyMarks.filter((mark) => mark.name === CHANNEL_READ_MARK).map((mark) => [mark.id, mark]))
  const requests = reads.filter(({ startMs }) => startMs <= cutoffMs).map((read) => {
    const { path, readId, startMs } = read
    const mark = readId === null ? undefined : byId.get(readId)
    const reasons = read.timeline ? [read.timeline.reason] : mark?.reasons ?? (isInitialTimelineRequest(path, 'GET')
      ? [new URL(path, 'https://localhost').searchParams.has('history_generation') ? 'generation-mismatch' : 'initial'] : [])
    return {
      ...read, reasons,
      ...(read.headersMs === null || read.headersMs > cutoffMs ? { status: null } : {}),
      ...(read.failedMs != null && read.failedMs > cutoffMs ? { failedMs: null, failure: null } : {}),
      headersMs: read.headersMs !== null && read.headersMs <= cutoffMs ? read.headersMs : null,
      endMs: read.endMs !== null && read.endMs <= cutoffMs ? read.endMs : null,
      abortedMs: read.abortedMs !== null && read.abortedMs <= cutoffMs ? read.abortedMs : null,
      postReadyReconcile: isChannelsRead(path) && socketReadyMs !== null && startMs >= socketReadyMs && reasons.includes('reconcile'),
    }
  })
  const reconcileEndMs = requests.find((read) => read.postReadyReconcile)?.endMs ?? null
  return { cutoffMs, listVisibleMs, socketReadyMs, reconcileEndMs,
    wasmInitResolvedMs: wasmInitResolvedMs !== null && wasmInitResolvedMs <= cutoffMs ? wasmInitResolvedMs : null, marks: timelyMarks, requests }
}

export type StartupObservation = ReturnType<typeof startupObservation>

export function followupEnd(timelineMs: number) {
  return timelineMs + STARTUP_FOLLOWUP_MS
}

export function observationConfirmed(observation: StartupObservation, arm: StartupArm) {
  return observation.requests.every(({ path, readId, reasons, timeline }) => {
    if (arm === 'A″' && isInitialTimelineRequest(path, 'GET')) return timeline != null
    if (isChannelsRead(path) || (isStagedArm(arm) && isListRequest(path, 'GET'))) return readId !== null && reasons.length > 0
    return true
  })
}
