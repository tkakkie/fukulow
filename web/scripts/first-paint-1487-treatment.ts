import type { Condition1487 } from './first-paint-1487-fault.ts'
import { isInitialTimelineRequest, isListRequest } from './first-paint-startup-fault.ts'
import { isChannelsRead, STARTUP_LIST_SUPERSEDED } from './first-paint-startup-observation.ts'
import { validateTreatment } from './first-paint-startup-treatment.ts'
import type { captureStartupNavigation } from './first-paint-startup-capture.ts'

export type Capture1487 = Awaited<ReturnType<typeof captureStartupNavigation>>

export function check1487(run: Capture1487, condition: Condition1487, warmup = false) {
  const requests = run.observation?.requests ?? []
  const lists = requests.filter(({ path }) => isListRequest(path, 'GET'))
  const timelines = requests.filter(({ path }) => isInitialTimelineRequest(path, 'GET'))
  const [list] = lists
  const [timeline] = timelines
  const [first, second] = run.injections
  const proxy = (index: number | null | undefined) => index == null ? undefined : run.proxyRequests[index]
  const initialList = proxy(list?.proxyRequestIndex)
  const initialTimeline = proxy(timeline?.proxyRequestIndex)
  const listEnd = list?.endMs
  const timelineEnd = timeline?.endMs
  const order = listEnd == null || timelineEnd == null ? 'unobserved' :
    listEnd < timelineEnd ? 'list-first' : timelineEnd < listEnd ? 'timeline-first' : 'tie'
  const failures: string[] = validateTreatment({ ...run, injections: [] }, { kind: 'none' }, 'unthrottled')
    .filter(failure => !(warmup && failure === 'warm_asset_cache_unconfirmed'))
  if (!run.position1487 || !run.observation) failures.push('missing_capture')
  if (run.observation?.listVisibleMs == null && run.observationEndMs < run.capMs) failures.push('missing_list_visible')
  if (run.pageErrors1487?.length) failures.push('capture_failed')
  if (run.proxyRequests.some(({ outcome, upgrade, status }) => outcome === 'response' && !upgrade && status !== 200)) {
    failures.push('unexpected_proxy_status')
  }
  const delayed = (injection: typeof first, read: typeof list, ms: number, bodyOnly = false) => {
    const response = proxy(read?.proxyRequestIndex)
    const transfer = response?.transfer
    if (!injection || !response || !transfer || read.endMs === null || response.outcome !== 'response' ||
        injection.requestIndex !== read.proxyRequestIndex || injection.fault.kind !== 'delay' || injection.fault.ms !== ms ||
        !!injection.bodyOnly !== bodyOnly || injection.outcome !== 'applied' ||
        injection.heldMs === null || injection.heldMs < ms || injection.delayEndAt === null ||
        response.headersAt === null || response.bodyEndAt === null || response.bodyEndAt < injection.delayEndAt ||
        transfer.upstreamCompleteAt === null || transfer.upstreamBodyBytes !== transfer.downstreamBodyBytes) return false
    return bodyOnly ? injection.delayEndAt - response.headersAt >= ms :
      response.headersAt >= injection.delayEndAt && injection.delayEndAt - transfer.upstreamCompleteAt >= ms
  }

  let matched = false
  if (condition === 'natural') {
    matched = run.injections.length === 0
  } else if (condition === 'list-first') {
    const reissues = requests.filter(({ path }) => /\/timeline(?:\?|$)/.test(path) &&
      !new URL(path, 'https://localhost').searchParams.has('before_position') &&
      !new URL(path, 'https://localhost').searchParams.has('after_position'))
    matched = run.injections.length === 1 && timelines.length === 1 && reissues.length === 0 &&
      run.proxyRequests.filter(({ path, method }) => isInitialTimelineRequest(path, method)).length === 1 &&
      order === 'list-first' && delayed(first, timeline, 300, true)
  } else if (condition === 'list-delayed') {
    matched = run.injections.length === 1 && order === 'timeline-first' && delayed(first, list, 300)
  } else {
    const reconcile = requests.find(({ path }) => isChannelsRead(path))
    const abort = run.startupRequests.find(row => row.proxyRequestIndex === first?.requestIndex)?.fetch
    const superseded = run.observation?.marks.find(mark => mark.name === STARTUP_LIST_SUPERSEDED && mark.id === list?.readId)
    matched = run.injections.length === 2 && lists.length === 1 && first.fault.kind === 'hang' && first.outcome === 'released' &&
      first.requestIndex === list?.proxyRequestIndex && initialList?.outcome === 'client-abort' &&
      initialList.headersAt === null && initialList.transfer?.upstreamDispatchAt === null &&
      abort?.signalAbortedAtMs != null && abort.signalAborted && superseded !== undefined &&
      superseded.id !== null && superseded.atMs <= abort.signalAbortedAtMs && reconcile?.postReadyReconcile === true &&
      reconcile.startMs >= abort.signalAbortedAtMs && delayed(second, reconcile, 350)
  }
  if (!matched) failures.push('treatment_unconfirmed')
  return { failures, order, timelineStatus: initialTimeline?.status ?? null }
}
