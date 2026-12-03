import type { PrefetchRunEvidence } from './first-paint-prefetch.ts'
import type { RequestStart, RunCapture } from './first-paint-1343-capture.ts'
import type { Cell, Arm } from './first-paint-1343-cells.ts'
import { record } from './first-paint-1343-results.ts'
import { CHANNEL_FIRST_VISIT_ID, HOT_CHANNEL_ID, ORG_A_ID } from '../web/scripts/first-paint-scenarios-summary.ts'

export type Observation = { complete: boolean; violated: boolean }
export const requestCriteria = ['zero-probes', 'zero-speculative-retries', 'zero-queued-work-after-cancel'] as const
type RequestCriterion = typeof requestCriteria[number]

const ordinaryReasons = ['normal', 'pagination', 'invalidation recovery', 'startup']
const positive = (value: unknown) => Number.isSafeInteger(value) && Number(value) > 0
const count = (value: unknown) => Number.isSafeInteger(value) && Number(value) >= 0
const time = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
function httpUrl(value: unknown) {
  if (typeof value !== 'string') return
  const url = URL.parse(value)
  if (url && /^https?:$/.test(url.protocol) && url.href === value && !url.hash) return url
}

function readCapture(value: unknown): RunCapture | undefined {
  if (!record(value) || value.version !== 1 || !positive(value.intentId) ||
      !time(value.startedAt) || !time(value.endedAt) || value.endedAt <= value.startedAt ||
      !time(value.wallEndMs) || value.wallEndMs < value.endedAt ||
      !(value.cancelledAt === null ||
        time(value.cancelledAt) && value.startedAt <= value.cancelledAt && value.cancelledAt <= value.endedAt) ||
      !Array.isArray(value.requests) ||
      !Array.isArray(value.fetchGets) || !Array.isArray(value.networkGets)) return
  const initial = httpUrl(value.initialUrl)
  if (!initial || initial.href !== `${initial.origin}/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}` ||
      value.targetTimeline !== `${initial.origin}/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`) return
  return value as RunCapture
}

function validStart(row: unknown, capture: RunCapture): row is RequestStart {
  return record(row) && positive(row.id) && httpUrl(row.url) !== undefined && time(row.at) && row.at <= capture.endedAt &&
    typeof row.reason === 'string' &&
    (row.purpose === 'ordinary' && ordinaryReasons.includes(row.reason) ||
      row.purpose === 'speculative' && row.reason === 'speculative' ||
      row.purpose === 'probe' && (row.reason === 'speculative' || ordinaryReasons.includes(row.reason))) &&
    typeof row.afterCancel === 'boolean' && typeof row.aborted === 'boolean' &&
    (capture.cancelledAt === null ? !row.afterCancel : row.at === capture.cancelledAt || row.afterCancel === (row.at > capture.cancelledAt))
}

function accountedGets(capture: RunCapture, apiGets: number) {
  const { requests, fetchGets, networkGets, initialUrl } = capture
  const starts = new Map<number, RequestStart>()
  for (const request of requests) {
    if (!validStart(request, capture) || starts.has(request.id)) return false
    starts.set(request.id, request)
  }
  const origin = new URL(initialUrl).origin
  const fetches = new Map<string, { started: number; required: number }>()
  let observedApi = 0
  for (const row of fetchGets) {
    if (!record(row)) return false
    const url = httpUrl(row.url)
    if (!url) return false
    let required = true
    if (row.requestId === null) {
      if (row.reason !== 'wasm' || url.origin !== origin ||
          !/^\/assets\/fukulow_client_core_bg-[\w-]+\.wasm$/.test(url.pathname)) return false
    } else {
      const request = starts.get(row.requestId)
      if (row.reason !== null || !positive(row.requestId) || request?.url !== row.url) return false
      required = !request.aborted
      starts.delete(row.requestId)
    }
    if (url.origin === origin && url.pathname.startsWith('/api/')) observedApi++
    const tally = fetches.get(row.url) ?? { started: 0, required: 0 }
    tally.started++
    if (required) tally.required++
    fetches.set(row.url, tally)
  }
  if (starts.size > 0 || observedApi !== apiGets) return false
  let navigations = 0
  const networkIds = new Set<string>()
  for (const row of networkGets) {
    if (!record(row) || typeof row.id !== 'string' || !row.id || networkIds.has(row.id) || row.redirected !== false ||
        typeof row.source !== 'string') return false
    networkIds.add(row.id)
    const url = httpUrl(row.url)
    if (!url) return false
    if (row.reason === 'navigation' && row.source === 'Document' && row.url === initialUrl) {
      navigations++
    } else if (row.reason === 'asset' && url.origin === origin && (
      /^(Script|Stylesheet|Font|Image)$/.test(row.source) && url.pathname.startsWith('/assets/') ||
      /^(Image|Other)$/.test(row.source) && /^\/(favicon\.svg|favicon-32\.png|apple-touch-icon\.png|logo-mono\.svg)$/.test(url.pathname)
    )) {
      continue
    } else {
      if (row.reason !== null || row.source !== 'Fetch') return false
      const matching = fetches.get(row.url)
      if (!matching?.started) return false
      matching.started--
      matching.required--
    }
  }
  return navigations === 1 && Array.from(fetches.values()).every(row => row.required <= 0)
}

function validLineage(request: RequestStart, capture: RunCapture): boolean {
  const lineage = request.lineage
  return record(lineage) && lineage.intentId === capture.intentId && positive(lineage.attempt) && request.at >= capture.startedAt
}

function cancelObservation(capture: RunCapture, starts: RequestStart[], speculations: RequestStart[], arm: Arm): Observation {
  const { cancel, cancelledAt, endedAt, intentId } = capture
  if (cancelledAt === null || !record(cancel)) return { complete: false, violated: false }
  const { atCancel, atEnd } = cancel
  const validSnapshot = (row: unknown) => record(row) && row.intentId === intentId && time(row.at) &&
    count(row.controllers) && (arm === 'before' || Number(row.controllers) > 0) &&
    ['timers', 'callbacks', 'queuedFetches', 'inFlight'].every(field => count(row[field]))
  if (!validSnapshot(atCancel) || !validSnapshot(atEnd) || atCancel.at < cancelledAt ||
      atCancel.at > atEnd.at || atEnd.at < cancelledAt + 2_000 || atEnd.at > endedAt) return { complete: false, violated: false }
  const queued = (row: typeof atCancel) => row.timers + row.callbacks + row.queuedFetches
  const beforeCancel = speculations.filter(request => !request.afterCancel)
  const targetStarted = starts.some(request => {
    if (!request.afterCancel) return false
    const url = new URL(request.url)
    return url.origin + url.pathname === capture.targetTimeline &&
      !url.searchParams.has('as_of_seq') && !url.searchParams.has('before_position')
  })
  return {
    complete: true,
    violated: queued(atCancel) > 0 || queued(atEnd) > 0 || atEnd.inFlight > 0 ||
      atCancel.inFlight > beforeCancel.length || targetStarted || speculations.some(request => request.afterCancel),
  }
}

export function observeRequests(run: PrefetchRunEvidence | undefined, cell: Cell, arm: Arm): Partial<Record<RequestCriterion, Observation>> {
  const capture = readCapture(run?.capture)
  if (!run || !capture) return {}
  const apiGets = Object.entries(run.counts).reduce((sum, [path, reasons]) =>
    path.startsWith('GET ') ? sum + Object.values(reasons).reduce((n, row) => n + row.started, 0) : sum, 0)
  const getsAccounted = accountedGets(capture, apiGets)
  const valid = capture.requests.filter(row => validStart(row, capture))
  const speculations = valid.filter(request => request.purpose === 'speculative' && validLineage(request, capture))
  const expected = Object.values(run.counts).reduce((sum, byReason) => sum + (byReason.speculative?.started ?? 0), 0)
  const lineageComplete = getsAccounted && expected === speculations.length &&
    valid.every(row => row.purpose === 'speculative' ? validLineage(row, capture) : row.lineage === null)
  const cancel = cell.cancel ? cancelObservation(capture, valid, speculations, arm) : undefined
  return {
    'zero-probes': { complete: getsAccounted, violated: valid.some(request => request.purpose === 'probe') },
    'zero-speculative-retries': {
      complete: lineageComplete,
      violated: speculations.some(request => request.lineage!.attempt > 1) || new Set(speculations.map(row => row.id)).size > 1,
    },
    ...(cancel && { 'zero-queued-work-after-cancel': {
      complete: cancel.complete && lineageComplete,
      violated: cancel.violated,
    } }),
  }
}
