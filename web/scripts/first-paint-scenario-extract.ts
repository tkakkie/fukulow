import type { PhaseMetricsSnapshot, ScenarioApiCall } from './first-paint-scenarios-summary.ts'

export async function extractPhaseMetricsInPage(args: {
  settleTimeoutMs: number
}): Promise<PhaseMetricsSnapshot> {
  type RawPhaseApiCall = {
    method: string
    path: string
    start: number
    end: number | null
    status: number
    done: Promise<void>
    headersEnd: number
    bodySizeInput?: { url: string; requestBody?: string | number }
  }
  const s = (
    window as unknown as {
      __fp345: {
        phaseStartMs: number
        phaseApiStartIndex: number
        timelineVisibleMs: number | null
        timelinePaintedMs: number | null
        firstNamedRowMs: number | null
        firstRowMs: number | null
        skeletonSeen: boolean
        wsSubscribedMs: number | null
        apiCalls: RawPhaseApiCall[]
      }
    }
  ).__fp345

  const trackedCalls = s.apiCalls.slice(s.phaseApiStartIndex)
  if (args.settleTimeoutMs > 0 && trackedCalls.some((c) => c.end === null)) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(trackedCalls.map((c) => c.done)),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, args.settleTimeoutMs)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  const origin = s.phaseStartMs
  const rel = (t: number | null): number | null => (t === null ? null : Number((t - origin).toFixed(2)))
  const apiCalls: ScenarioApiCall[] = trackedCalls.map((c) => {
    const end = c.end ?? performance.now()
    return {
      method: c.method,
      path: c.path,
      start: Number((c.start - origin).toFixed(2)),
      duration: Number((end - c.start).toFixed(2)),
      status: c.status,
    }
  })

  // Match browser entries after capturing timings. A missing entry must not
  // borrow the bytes of an earlier request or a retry to the same URL.
  const nextStartByUrl = new Map<string, number>()
  for (let i = trackedCalls.length - 1; i >= 0; i--) {
    const { bodySizeInput, start, headersEnd, status } = trackedCalls[i]
    if (!bodySizeInput) continue
    const { url, requestBody } = bodySizeInput
    const call = apiCalls[i]
    const nextStart = nextStartByUrl.get(url) ?? Infinity
    nextStartByUrl.set(url, start)
    if (typeof requestBody === 'string') call.requestBodyBytes = new TextEncoder().encode(requestBody).byteLength
    else if (requestBody !== undefined) call.requestBodyBytes = requestBody
    if (status === 0) continue
    const entries = (performance.getEntriesByName(url, 'resource') as PerformanceResourceTiming[])
      .filter((entry) => entry.initiatorType === 'fetch' &&
        entry.startTime >= start && entry.startTime < nextStart && entry.startTime <= headersEnd)
    if (entries.length === 1) {
      call.responseEncodedBodyBytes = entries[0].encodedBodySize
      call.responseDecodedBodyBytes = entries[0].decodedBodySize
    }
  }

  return {
    pathname: window.location.pathname,
    phaseStartMs: origin,
    timelineVisibleMs: rel(s.timelineVisibleMs),
    timelinePaintedMs: rel(s.timelinePaintedMs),
    firstNamedRowMs: rel(s.firstNamedRowMs),
    firstRowMs: rel(s.firstRowMs),
    skeletonSeen: Boolean(s.skeletonSeen),
    wsResubscribedMs: rel(s.wsSubscribedMs),
    apiCalls,
  }
}
