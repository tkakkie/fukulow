export const TIMELINE_HEADERS = 'fukulow:startup:timeline-headers'
export const TIMELINE_GRACE_ARMED = 'fukulow:startup:timeline-grace-armed'
export const TIMELINE_FALLBACK_START = 'fukulow:startup:timeline-fallback-start'
export const TIMELINE_FALLBACK_OUTCOME = 'fukulow:startup:timeline-fallback-outcome'
export const TIMELINE_LOSER_RETIRED = 'fukulow:startup:timeline-loser-retired'

const reasons = ['initial', 'headers-grace', 'generation-mismatch', 'legacy-fallback', 'startup-recovery'] as const
const timelineHeaderNames = ['x-fukulow-timeline-read-id', 'x-fukulow-timeline-read-attempt', 'x-fukulow-timeline-read-reason'] as const

export type TimelineTag = {
  requestId: string
  endpoint: 'initial-timeline' | 'timeline'
  attempt: 1 | 2 | 3
  reason: typeof reasons[number]
}
export type TimelineMark = TimelineTag & {
  outcome?: 'authorized' | 'ineligible' | 'failed' | 'deadline' | number
  settled?: boolean
}

export const timelineEndpoint = (path: string): TimelineTag['endpoint'] | null =>
  /^\/api\/v1\/orgs\/[^/]+\/initial-timeline(?:\?|$)/.test(path) ? 'initial-timeline' :
    /^\/api\/v1\/orgs\/[^/]+\/channels\/[^/]+\/timeline(?:\?|$)/.test(path) ? 'timeline' : null

export function validTimelineTag(tag: unknown): tag is TimelineTag {
  if (!tag || typeof tag !== 'object') return false
  const { requestId, endpoint, attempt, reason } = tag as TimelineTag
  return typeof requestId === 'string' && /^tl-[1-9]\d*$/.test(requestId) &&
    ((endpoint === 'initial-timeline' && ((attempt === 1 && reason === 'initial') ||
      (attempt === 2 && (reason === 'headers-grace' || reason === 'generation-mismatch')))) ||
      (endpoint === 'timeline' && ((attempt === 2 && reason === 'legacy-fallback') ||
        (attempt === 3 && reason === 'startup-recovery'))))
}

export function timelineTag(path: string, header: (name: string) => unknown): TimelineTag | null {
  const [requestId, attempt, reason] = timelineHeaderNames.map(header)
  const tag = { requestId, endpoint: timelineEndpoint(path), attempt: typeof attempt === 'string' ? Number(attempt) : null, reason }
  return validTimelineTag(tag) ? tag : null
}

export function validTimelineMark(name: string, tag: unknown) {
  if (!validTimelineTag(tag)) return false
  const { outcome, settled } = tag as TimelineMark
  if (name === TIMELINE_FALLBACK_OUTCOME) return tag.reason === 'headers-grace' && settled === undefined &&
    (['authorized', 'ineligible', 'failed', 'deadline'].some((value) => value === outcome) ||
      (typeof outcome === 'number' && Number.isInteger(outcome) && outcome >= 100 && outcome <= 599))
  if (name === TIMELINE_LOSER_RETIRED) return typeof settled === 'boolean' && outcome === undefined
  return settled === undefined && outcome === undefined &&
    (name !== TIMELINE_GRACE_ARMED || tag.reason === 'initial') &&
    (name !== TIMELINE_FALLBACK_START || tag.reason === 'headers-grace')
}

export const typedTimelineMark = (name: string) =>
  [TIMELINE_HEADERS, TIMELINE_GRACE_ARMED, TIMELINE_FALLBACK_START, TIMELINE_FALLBACK_OUTCOME, TIMELINE_LOSER_RETIRED].includes(name)
