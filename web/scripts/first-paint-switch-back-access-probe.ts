// Browser-side observations for the switch-back access scenarios.
export const CONFIRMED_REFRESH_TIMEOUT_MS = 40_000

type AccessRead = {
  method: string
  rawPathname: string
  search: string
  status: number
  start: number
  bodyReadEnd?: number
  end: number | null
  readId: string | null
}

type PhaseOptions = {
  expectedOrg: string
  expectedChannel: string
  expectedUrlPrefix: string
  trackSkeleton?: boolean
  switchBackExpectedRowCount?: number
}

type SwitchBackProbe = {
  __fp345: {
    beginPhase: (options: PhaseOptions) => number
    checkDom: () => void
    holdAccessRefresh: () => boolean
    releaseAccessRefresh: () => void
    apiCalls: AccessRead[]
    lastRoleInvalidationMs: number | null
    firstRowMs: number | null
    timelinePaintedMs: number | null
    wsSubscribedMs: number | null
  }
  __fpAccessFrames?: AccessFrames
  __fpReportForbiddenRow?: () => Promise<void>
}

export type AccessFrames = {
  rowPainted: boolean
  rowPaintedBeforeSubscribed: boolean
  unavailableShown: boolean
  targetFrames: number
}

export function holdAccessRefreshInPage(): boolean {
  return (window as unknown as SwitchBackProbe).__fp345.holdAccessRefresh()
}

export function releaseAccessRefreshInPage(): void {
  (window as unknown as SwitchBackProbe).__fp345.releaseAccessRefresh()
}

export function refreshObservationInPage(args: {
  org: string
  leftAt: number
  returnAt?: number
  waitLimitMs: number
}): { refreshWaitMs: number | null; refreshCompleted: boolean } | false {
  const { __fp345: probe } = window as unknown as SwitchBackProbe
  const deadline = args.leftAt + args.waitLimitMs
  const cutoff = args.returnAt ?? Math.min(performance.now(), deadline)
  const mePath = `/api/v1/orgs/${args.org}/me`
  const channelsPath = `/api/v1/orgs/${args.org}/channels`
  const isAway = (t: number | null | undefined) => t != null && t > args.leftAt && t <= cutoff
  if (args.returnAt !== undefined) {
    return { refreshWaitMs: null, refreshCompleted: probe.apiCalls.some((call) =>
      call.method === 'GET' && call.status > 0 && isAway(call.bodyReadEnd ?? call.end) &&
      (call.rawPathname === mePath || call.rawPathname === channelsPath)) }
  }

  const completed = probe.apiCalls.filter((call) => call.method === 'GET' && call.status === 200 && isAway(call.bodyReadEnd))
  // Only the Channel list carries a reason mark. Require periodic evidence there
  // and exclude Role reads that could come from a notice or reconnect while away.
  const role = completed.find((call) => call.rawPathname === mePath && call.start > args.leftAt)
  if (role && (probe.lastRoleInvalidationMs === null || probe.lastRoleInvalidationMs <= args.leftAt)) {
    const periodicIds = new Set(performance.getEntriesByName('fukulow:read:channels', 'mark').flatMap((entry) => {
      const detail = (entry as PerformanceMark).detail
      return Array.isArray(detail?.reasons) && detail.reasons.includes('periodic') ? [detail.id] : []
    }))
    const list = completed.find((call) => call.rawPathname === channelsPath && new URLSearchParams(call.search).get('archived') !== 'true' &&
      call.start > args.leftAt && call.readId !== null && periodicIds.has(call.readId))
    if (list) {
      return { refreshWaitMs: Math.max(role.bodyReadEnd!, list.bodyReadEnd!) - args.leftAt, refreshCompleted: true }
    }
  }
  if (performance.now() >= deadline) return { refreshWaitMs: null, refreshCompleted: false }
  return false
}

export function switchToChannelInPage(options: PhaseOptions): number | null {
  const button = document.querySelector<HTMLButtonElement>(
    `li.channel-list__item[data-channel-id="${options.expectedChannel}"] button.ui-list-row`,
  )
  const probe = (window as unknown as SwitchBackProbe).__fp345
  if (!button || !probe) return null
  const start = probe.beginPhase(options)
  button.click()
  return start
}

export function waitForAccessTimelineInPage(args: { path: string; requireSubscribed: boolean }) {
  const probe = (window as unknown as SwitchBackProbe).__fp345
  if (!probe || window.location.pathname !== args.path) return false
  probe.checkDom()
  return probe.timelinePaintedMs !== null &&
    (args.requireSubscribed ? probe.wsSubscribedMs !== null : probe.firstRowMs !== null)
}

export function returnToChannelInPage(args: {
  phase: PhaseOptions
  fromPath: string
  revoked: boolean
  exposureBeforeSubscribed: boolean
  seedIds: string[]
}): number | null {
  const w = window as unknown as SwitchBackProbe
  const probe = w.__fp345
  if (!probe || window.location.pathname !== args.fromPath) return null
  const { phase, revoked } = args
  const button = document.querySelector<HTMLButtonElement>(
    `li.channel-list__item[data-channel-id="${phase.expectedChannel}"] button.ui-list-row`,
  )
  if (!revoked && !button) return null

  const seedIds = new Set(args.seedIds)
  const frames: AccessFrames = { rowPainted: false, rowPaintedBeforeSubscribed: false, unavailableShown: false, targetFrames: 0 }
  w.__fpAccessFrames = frames
  let sentExposure = false
  const visible = (el: Element, clip?: DOMRect) => {
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true, contentVisibilityAuto: true })) return false
    const rect = el.getBoundingClientRect()
    if (rect.width <= 0 || rect.height <= 0) return false
    return rect.bottom > Math.max(0, clip?.top ?? 0) && rect.top < Math.min(window.innerHeight, clip?.bottom ?? window.innerHeight) &&
      rect.right > Math.max(0, clip?.left ?? 0) && rect.left < Math.min(window.innerWidth, clip?.right ?? window.innerWidth)
  }
  const sample = () => {
    const atTarget = window.location.pathname === phase.expectedUrlPrefix
    if (atTarget) frames.targetFrames += 1
    if (!frames.rowPainted || (!frames.rowPaintedBeforeSubscribed && probe.wsSubscribedMs === null)) {
      const scroll = document.querySelector('#main-content .timeline-scroll')
      const clip = scroll?.getBoundingClientRect()
      for (const row of scroll?.querySelectorAll('.timeline-list [data-message-id]') ?? []) {
        const id = row.getAttribute('data-message-id')!
        // The revoked target has only seeded Messages. For regular returns,
        // skip every c2 Message, including ones newly mounted during the switch.
        if (revoked ? !seedIds.has(id) : seedIds.has(id)) continue
        if (!visible(row, clip)) continue
        frames.rowPainted = true
        if (probe.wsSubscribedMs === null) frames.rowPaintedBeforeSubscribed = true
        if (!sentExposure && (revoked || (args.exposureBeforeSubscribed && frames.rowPaintedBeforeSubscribed))) {
          sentExposure = true
          void w.__fpReportForbiddenRow?.().catch(() => {})
        }
        break
      }
    }
    if (revoked) {
      frames.unavailableShown = atTarget && Array.from(document.querySelectorAll('#main-content [role="alert"]')).some(
        (alert) => alert.textContent?.includes('このチャンネルは利用できません') && visible(alert),
      )
    }
    requestAnimationFrame(sample)
  }
  const start = probe.beginPhase(phase)
  // The revoke notice can remove c1 from the list. Browser Back follows the
  // same SPA entry and exercises the retained state without a document reload.
  if (revoked) window.history.back()
  else button!.click()
  requestAnimationFrame(sample)
  return start
}

export function unavailableFrameInPage(): boolean {
  return Boolean((window as unknown as SwitchBackProbe).__fpAccessFrames?.unavailableShown)
}

export function readAccessFramesInPage(): AccessFrames | null {
  return (window as unknown as SwitchBackProbe).__fpAccessFrames ?? null
}
