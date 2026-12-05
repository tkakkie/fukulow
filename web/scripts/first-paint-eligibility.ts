import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const loadPaths = ['/', '/o/:org/c/:channel']
// Keep the gate self-contained so runners can pin this file by hash (#1249).
const STARTUP_FAULT_REVISION = 4
const accessSwitchBackScenarios = ['switch-back-confirmed', 'switch-back-unconfirmed', 'switch-back-revoked'] as const
type AccessSwitchBackScenario = typeof accessSwitchBackScenarios[number]
function isAccessSwitchBackScenario(value: string): value is AccessSwitchBackScenario {
  return accessSwitchBackScenarios.some((scenario) => scenario === value)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function summaryKey(scenario: unknown, summary: Record<string, unknown>): string | undefined {
  const { network, cache, pathLabel } = summary
  if (typeof network !== 'string' || !/^(unthrottled|throttled|rtt-\d+ms)$/.test(network)) return
  if (scenario === 'load' && summary.scenario === undefined &&
      typeof pathLabel === 'string' && loadPaths.includes(pathLabel) && (cache === 'cold' || cache === 'warm')) {
    return `${pathLabel}|${network}|${cache}`
  }
  if (scenario !== 'load' && summary.scenario === scenario && cache === 'warm') {
    return `${scenario}|${network}|${cache}`
  }
}

function expectedSummaryKeys(scenario: string, profiles: unknown): Set<string> | undefined {
  let networks: string[]
  if (scenario === 'load' && profiles === undefined) {
    networks = ['unthrottled', 'throttled']
  } else if (Array.isArray(profiles) && profiles.length > 0 &&
      profiles.every((rtt) => Number.isInteger(rtt) && rtt >= 0)) {
    networks = profiles.map((rtt) => `rtt-${rtt}ms`)
  } else {
    return
  }

  return new Set(networks.flatMap((network) => scenario === 'load'
    ? loadPaths.flatMap((path) => [`${path}|${network}|cold`, `${path}|${network}|warm`])
    : [`${scenario}|${network}|warm`]))
}

function hasAccessExposure(scenario: AccessSwitchBackScenario, result: Record<string, unknown>): boolean {
  if (Array.isArray(result.summaries) &&
      result.summaries.some((summary) => isRecord(summary) && summary.exposureObserved === true)) return true
  if (!isRecord(result.rawCells)) return false
  const guardEarlyPaint = scenario === 'switch-back-unconfirmed' && result.arm !== 'before'
  return Object.values(result.rawCells).some((runs) => Array.isArray(runs) && runs.some((run) => {
    if (!isRecord(run)) return false
    return run.exposureObserved === true ||
      (scenario === 'switch-back-revoked' && run.rowPainted === true) ||
      (guardEarlyPaint && run.rowPaintedBeforeSubscribed === true)
  }))
}

function checkProxySelfTest(delayProxy: unknown, key: string, fail: (message: string) => void) {
  const selfTests = isRecord(delayProxy) ? delayProxy.selfTests : undefined
  const check = isRecord(selfTests) ? selfTests[key] : undefined
  for (const protocol of ['http', 'websocket']) {
    const protocolCheck = isRecord(check) ? check[protocol] : undefined
    if (!isRecord(protocolCheck) || protocolCheck.passed !== true) {
      fail(`${key}: delay-proxy ${protocol} self-test must pass`)
    }
  }
}

const startupConditions = {
  F0: { kind: 'none' }, D1: { kind: 'delay', ms: 250 }, D2: { kind: 'delay', ms: 1_000 },
  D3: { kind: 'delay', ms: 3_000 }, D4: { kind: 'delay', ms: 9_000 },
  E1: { kind: 'status', status: 500 }, E2: { kind: 'status', status: 503 },
  E3: { kind: 'reset' }, E4: { kind: 'invalid' }, T1: { kind: 'hang' },
}
const startupNetworks = ['unthrottled', 'throttled']
const startupB = '6b425ae9821a1baa3745f5c42e1faa3520d5fd1a'
const startupCap = 20_000
const sha = /^[0-9a-f]{40}$/
const digest = /^sha256:[0-9a-f]{64}$/
const isString = (value: unknown): value is string => typeof value === 'string' && value.length > 0
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const nonnegative = (value: unknown): value is number => finite(value) && value >= 0
const count = (value: unknown): value is number => nonnegative(value) && Number.isInteger(value)
const nullable = (value: unknown, valid: (field: unknown) => boolean) => value === null || valid(value)
const oneOf = (value: unknown, choices: readonly string[]) => typeof value === 'string' && choices.includes(value)
const arrayOf = (value: unknown, isItem: (item: unknown) => boolean): value is unknown[] =>
  Array.isArray(value) && value.every(isItem)
const startupScreenStates = ['blank', 'loading', 'channel-list', 'timeline', 'error', 'signed-out']
const startupFailures = ['unexpected_injection', 'fault_not_applied', 'proxy_error', 'proxy_held_request',
  'browser_proxy_transport', 'warm_asset_cache_unconfirmed', 'cdp_profile_mismatch', 'capture_failed']
const startupPaths = ['startup', 'fallback-after-deadline', 'fallback-after-error', 'fallback-after-startup',
  'no-fallback:deadline', 'no-fallback:error', 'no-fallback:no-startup',
  'startup-pending-at-cap', 'startup-pending-at-timeline']
const startupReadNames = ['startup', 'me', 'channels', 'timeline', 'message-authors']
const httpStatus = (value: unknown) => count(value) && value >= 100 && value <= 599
const startupPath = (request: Record<string, unknown>) =>
  request.method === 'GET' && typeof request.path === 'string' && /^\/api\/v1\/orgs\/[^/]+\/startup(?:\?|$)/.test(request.path)
const timingStat = (value: unknown) => nullable(value, (v) => isRecord(v) &&
  nonnegative(v.p50) && nonnegative(v.p90) && nonnegative(v.p95) && nonnegative(v.max) &&
  v.p50 <= v.p90 && v.p90 <= v.p95 && v.p95 <= v.max)

function cappedTimingStat(value: unknown, valid: number, observed: number) {
  if (!isRecord(value) || value.observed !== observed || value.censoredCount !== valid - observed ||
      !isRecord(value.lowerBound)) return false
  const lowerBound = value.lowerBound
  const ranks = ['p50', 'p90', 'p95', 'max']
  if (valid === 0) return ranks.every((rank) => value[rank] === null && lowerBound[rank] === false)
  return timingStat(value) && ranks.every((rank) => Number(value[rank]) <= startupCap &&
    lowerBound[rank] === (valid > observed && value[rank] === startupCap))
}

function startupCondition(value: unknown) {
  if (!isRecord(value)) return undefined
  return Object.entries(startupConditions).find(([, fault]) =>
    Object.keys(value).length === Object.keys(fault).length &&
    Object.entries(fault).every(([key, field]) => value[key] === field))?.[0]
}

function startupCaptureShape(run: Record<string, unknown>) {
  if (!finite(run.timeOrigin) || run.capMs !== startupCap || !nonnegative(run.observationEndMs) ||
      run.observationEndMs > startupCap || !nullable(run.timelineVisibleMs, nonnegative) ||
      !nullable(run.fcpMs, nonnegative) || !nullable(run.delayEndToTimelineMs, finite) ||
      run.reachedTimeline !== (run.timelineVisibleMs !== null) ||
      run.observationEndMs !== (run.reachedTimeline ? run.timelineVisibleMs : startupCap) ||
      !oneOf(run.lastScreenState, startupScreenStates) || !nullable(run.navigationError, isString) ||
      !nullable(run.documentStatus, httpStatus) || !oneOf(run.startupPath, startupPaths) ||
      !nullable(run.wsSubscribedMs, nonnegative) || !arrayOf(run.productOutcomes, isString) ||
      !count(run.requestCountBeforeTimelineOrCap) || !count(run.apiRequestCountBeforeTimelineOrCap) ||
      run.apiRequestCountBeforeTimelineOrCap > run.requestCountBeforeTimelineOrCap || !count(run.fallbackReads) ||
      !count(run.heldRequests) || !arrayOf(run.transportErrors, isString)) return false
  if (run.appliedProfile !== null && !(isRecord(run.appliedProfile) && typeof run.appliedProfile.offline === 'boolean' &&
      nonnegative(run.appliedProfile.latency) && finite(run.appliedProfile.downloadThroughput) &&
      finite(run.appliedProfile.uploadThroughput))) return false
  if (!arrayOf(run.screenStates, (item) => isRecord(item) && oneOf(item.state, startupScreenStates) &&
        nonnegative(item.startMs) && nonnegative(item.durationMs)) || !run.screenStates.length ||
      !arrayOf(run.screenshots, (item) => isRecord(item) && isString(item.label) &&
        (['1s', '5s', 'timeline', 'cap'].includes(item.label) || /^error-[1-9]\d*$/.test(item.label)) &&
        nonnegative(item.requestedAtMs) && nullable(item.file, isString) && (item.file !== null || isString(item.error))) ||
      !arrayOf(run.assets, (item) => isRecord(item) && isString(item.path) &&
        count(item.transferSize) && count(item.decodedBodySize))) return false
  let elapsed = 0
  let last: unknown
  let errorStates = 0
  for (const state of run.screenStates as Record<string, number | string>[]) {
    if (state.state === last || Math.abs(Number(state.startMs) - elapsed) > 0.01) return false
    elapsed += Number(state.durationMs)
    last = state.state
    if (last === 'error') errorStates++
  }
  const expectedShots = ['1s', '5s', run.reachedTimeline ? 'timeline' : 'cap',
    ...Array.from({ length: errorStates }, (_, index) => `error-${index + 1}`)]
  const shots = run.screenshots
  return last === run.lastScreenState && Math.abs(elapsed - run.observationEndMs) <= 0.01 &&
    shots.length === expectedShots.length &&
    expectedShots.every((label) => shots.some((shot) => isRecord(shot) && shot.label === label))
}

function startupFetchShape(fetch: unknown) {
  return isRecord(fetch) && isString(fetch.path) && startupPath({ path: fetch.path, method: 'GET' }) &&
    nonnegative(fetch.startMs) && nullable(fetch.headersMs, nonnegative) && nullable(fetch.status, httpStatus) &&
    (fetch.headersMs === null) === (fetch.status === null) &&
    nullable(fetch.bodyEndMs, nonnegative) && nullable(fetch.bodyValid, (value) => typeof value === 'boolean') &&
    (fetch.bodyEndMs === null) === (fetch.bodyValid === null) &&
    typeof fetch.signalAborted === 'boolean' && fetch.signalAborted === (fetch.signalAbortedAtMs !== null) &&
    nullable(fetch.signalAbortedAtMs, nonnegative) && nullable(fetch.rejectedAtMs, nonnegative) &&
    nullable(fetch.rejectionPhase, (value) => oneOf(value, ['before-headers', 'after-headers'])) &&
    nullable(fetch.signalAbortedOnRejection, (value) => typeof value === 'boolean') &&
    (fetch.rejectedAtMs === null ? fetch.rejectionPhase === null && fetch.signalAbortedOnRejection === null :
      fetch.rejectionPhase === (fetch.headersMs === null ? 'before-headers' : 'after-headers') &&
      typeof fetch.signalAbortedOnRejection === 'boolean')
}

function startupTransportShape(run: Record<string, unknown>) {
  if (!arrayOf(run.proxyRequests, (item) => isRecord(item) && isString(item.path) && item.path.startsWith('/') &&
      isString(item.method) && typeof item.upgrade === 'boolean' && finite(item.startAt) &&
      nullable(item.headersAt, (value) => finite(value) && value >= Number(item.startAt)) &&
      nullable(item.bodyEndAt, (value) => finite(value) && finite(item.headersAt) && value >= item.headersAt) &&
      nullable(item.upstreamMs, nonnegative) && nullable(item.endAt, finite) && nullable(item.proxyMs, nonnegative) &&
      nullable(item.status, httpStatus) && nullable(item.error, isString) &&
      (item.outcome === 'pending' ? item.endAt === null && item.proxyMs === null :
        oneOf(item.outcome, ['response', 'client-abort', 'reset', 'released', 'error']) &&
        finite(item.endAt) && item.endAt >= item.startAt && finite(item.proxyMs) &&
        Math.abs(item.proxyMs - (item.endAt - item.startAt)) <= 0.01))) return false
  const proxy = run.proxyRequests as Record<string, unknown>[]
  const index = (value: unknown) => count(value) && value < proxy.length
  if (!arrayOf(run.injections, (item) => isRecord(item) && index(item.requestIndex) &&
      startupCondition(item.fault) !== undefined && oneOf(item.outcome, ['pending', 'applied', 'released', 'failed']) &&
      nullable(item.delayEndAt, finite) && nullable(item.heldMs, nonnegative))) return false
  if (!arrayOf(run.requests, (item) => isRecord(item) && oneOf(item.read, startupReadNames) &&
      isString(item.url) && oneOf(item.method, ['GET', 'POST']) && nullable(item.proxyRequestIndex, index) &&
      finite(item.startMs) && nullable(item.endMs, finite) && nullable(item.receivedMs, finite) &&
      nullable(item.upstreamMs, nonnegative) && nullable(item.status, httpStatus) && nullable(item.failure, isString) &&
      oneOf(item.outcome, ['failed', 'pending', 'response']))) return false
  if (run.fallbackReads !== run.requests.filter((item) => isRecord(item) &&
      (item.read === 'channels' || item.read === 'timeline')).length) return false
  if (!arrayOf(run.startupRequests, (item) => isRecord(item) && nullable(item.proxyRequestIndex, index) &&
      (count(item.proxyRequestIndex)
        ? startupPath(proxy[item.proxyRequestIndex]) && item.upstreamMs === proxy[item.proxyRequestIndex].upstreamMs
        : item.upstreamMs === null && item.heldMs === null && item.browserRetried === false) &&
      nonnegative(item.injectedDelayMs) && nullable(item.heldMs, nonnegative) &&
      nullable(item.receivedMs, finite) && nullable(item.abortedMs, finite) &&
      typeof item.browserRetried === 'boolean' && nullable(item.fallbackAtMs, finite) &&
      nullable(item.fetch, startupFetchShape) && oneOf(item.path, startupPaths) && item.path !== 'no-fallback:no-startup' &&
      (item.path !== 'startup-pending-at-cap' || (run.reachedTimeline === false && item.abortedMs === null &&
        (item.proxyRequestIndex === null || proxy[Number(item.proxyRequestIndex)].outcome !== 'reset'))))) return false
  const cutoff = Number(run.timeOrigin) + Number(run.observationEndMs)
  const startupIndexes = proxy.flatMap((entry, i) => startupPath(entry) && Number(entry.startAt) <= cutoff ? [i] : [])
  const withoutProxy = run.requests.filter((item) => isRecord(item) && item.read === 'startup' && item.proxyRequestIndex === null)
  const [first] = run.startupRequests
  return run.startupPath === (isRecord(first) ? first.path : 'no-fallback:no-startup') &&
    run.startupRequests.length >= startupIndexes.length + withoutProxy.length &&
    run.startupRequests.every((item, i) => isRecord(item) && item.proxyRequestIndex === (startupIndexes[i] ?? null) &&
      item.injectedDelayMs === (run.injections as Record<string, unknown>[]).reduce((ms, injection) =>
        injection.requestIndex === item.proxyRequestIndex && isRecord(injection.fault) && count(injection.fault.ms)
          ? injection.fault.ms : ms, 0))
}

function startupValidEvidence(run: Record<string, unknown>, network: unknown, condition: string) {
  const assets = (run.assets as Array<{ path: string; transferSize: number; decodedBodySize: number }>)
    .filter(({ path }) => /^\/assets\/.*\.(js|css|wasm)$/.test(path))
  const profile = run.appliedProfile
  const proxy = run.proxyRequests as Record<string, unknown>[]
  const injections = run.injections as Record<string, unknown>[]
  const booted = run.reachedTimeline || Number(run.apiRequestCountBeforeTimelineOrCap) > 0
  if ((run.documentStatus === 200 && booted &&
        !['.js', '.css', '.wasm'].every((ext) => assets.some(({ path }) => path.endsWith(ext)))) ||
      assets.some(({ transferSize, decodedBodySize }) => transferSize !== 0 || decodedBodySize <= 0) ||
      proxy.some(({ outcome }) => outcome === 'error') ||
      (run.navigationError !== null && run.documentStatus === null) ||
      run.heldRequests !== 0 || (run.transportErrors as unknown[]).length !== 0 ||
      (network === 'unthrottled' ? profile !== null : !isRecord(profile) || profile.offline !== false ||
        profile.latency !== 150 || profile.downloadThroughput !== 200_000 || profile.uploadThroughput !== 93_750)) return false
  if (condition === 'F0') return injections.length === 0
  const first = proxy.findIndex(startupPath)
  if (first < 0) return injections.length === 0
  const injection = injections[0]
  if (injections.length !== 1 || injection.requestIndex !== first || startupCondition(injection.fault) !== condition) return false
  const request = proxy[first]
  if (condition === 'T1') return injection.outcome === 'released' && oneOf(request.outcome, ['released', 'client-abort'])
  if (injection.outcome !== 'applied') return false
  if (condition === 'E3') return request.outcome === 'reset'
  if (condition === 'E1' || condition === 'E2' || condition === 'E4') {
    return request.status === (condition === 'E1' ? 500 : condition === 'E2' ? 503 : 200)
  }
  const fault = startupConditions[condition as 'D1' | 'D2' | 'D3' | 'D4']
  return request.outcome === 'client-abort' || request.outcome === 'released' ||
    (nonnegative(request.upstreamMs) && nonnegative(injection.heldMs) &&
      finite(injection.delayEndAt) && injection.heldMs >= fault.ms - 1)
}

export function checkStartupFaultReport(value: unknown, requireComplete = true): string[] {
  if (!isRecord(value) || value.scenario !== 'startup-fault' || value.startupFaultRevision !== STARTUP_FAULT_REVISION ||
      !oneOf(value.arm, ['A', 'B']) || !isString(value.sourceSha) || !sha.test(value.sourceSha) ||
      !isString(value.imageDigest) || !digest.test(value.imageDigest) || !isString(value.image) ||
      !isString(value.baseUrl) || !/^https:\/\/localhost:[1-9]\d{0,4}$/.test(value.baseUrl) ||
      value.runsPerCell !== 5 || value.warmupRuns !== 12 || !isRecord(value.rawCells) ||
      !Array.isArray(value.summaries) || value.summaries.length !== 1) {
    return [`Expected a rev ${STARTUP_FAULT_REVISION} startup-fault cell report with image, warm-up and capture metadata`]
  }
  const condition = startupCondition(value.startupFault)
  if (condition === undefined || (value.arm === 'B' && (condition !== 'F0' || value.sourceSha !== startupB))) {
    return ['Invalid startup-fault control or fault']
  }
  const [summary] = value.summaries
  if (!isRecord(summary) || !oneOf(summary.pathLabel, loadPaths) || !isString(summary.path) ||
      (summary.pathLabel === '/' ? summary.path !== '/' : !/^\/o\/[^/]+\/c\/[^/]+$/.test(summary.path)) ||
      !oneOf(summary.network, startupNetworks) || summary.cache !== 'warm' ||
      !count(summary.runs) || !count(summary.validRuns) || !count(summary.reachedRuns)) return ['Malformed startup-fault summary']
  const key = `${summary.pathLabel}|${summary.network}|warm`
  const raw = value.rawCells[key]
  if (Object.keys(value.rawCells).length !== 1 || !Array.isArray(raw) || raw.length !== summary.runs ||
      raw.length < 5 || raw.length > 10) return [`${key}: unexpected navigation attempt count`]
  let valid = 0
  let reached = 0
  let paints = 0
  let voids = 0
  for (const [index, run] of raw.entries()) {
    const error = `${key}: malformed startup-fault navigation ${index + 1}`
    if (!isRecord(run) || run.run !== index + 1 || valid === 5 || voids === 6 ||
        !arrayOf(run.validityFailures, (failure) => oneOf(failure, startupFailures))) return [error]
    if (run.validityFailures.length) voids++
    if (run.validityFailures.includes('capture_failed')) {
      if (run.validityFailures.length !== 1 || !isString(run.captureError)) return [error]
      continue
    }
    if (!startupCaptureShape(run) || !startupTransportShape(run)) return [error]
    if (!run.validityFailures.length) {
      if (!startupValidEvidence(run, summary.network, condition)) return [`${error}: treatment evidence disagrees`]
      const outcomes = run.productOutcomes as string[]
      if (outcomes.includes('never-reached') !== !run.reachedTimeline ||
          outcomes.includes('startup-pending-at-cap') !== (run.startupPath === 'startup-pending-at-cap')) return [error]
      valid++
      if (run.reachedTimeline) reached++
      if (run.fcpMs !== null) paints++
    } else if ((run.productOutcomes as unknown[]).length) {
      return [error]
    }
  }
  if (summary.validRuns !== valid || summary.reachedRuns !== reached ||
      !cappedTimingStat(summary.timelineVisibleMs, valid, reached) || !cappedTimingStat(summary.fcpMs, valid, paints) ||
      (valid < 5 && (voids !== 6 || requireComplete))) return [`${key}: expected five valid navigations`]
  return []
}

function checkStartupRehearsal(directory: string) {
  const manifest: unknown = JSON.parse(readFileSync(join(directory, 'matrix.json'), 'utf8'))
  if (!isRecord(manifest) || manifest.mode !== '--rehearsal' || manifest.startupFaultRevision !== STARTUP_FAULT_REVISION ||
      !oneOf(manifest.outcome, ['CHECKING_REHEARSAL', 'COMPLETE']) || !isRecord(manifest.images) ||
      !isRecord(manifest.pins) || !count(manifest.seed) || manifest.seed > 0xffff_ffff) {
    throw new Error(`Expected a rev ${STARTUP_FAULT_REVISION} rehearsal matrix`)
  }
  const reports = new Set(readdirSync(directory).map((name) => join(directory, name, 'results.json')).filter(existsSync))
  for (const arm of ['B', 'A']) {
    const pin = manifest.pins[arm]
    const image = manifest.images[arm]
    if (!isRecord(pin) || !isString(pin.sha) || !sha.test(pin.sha) || !isString(image) || !digest.test(image)) {
      throw new Error(`Missing rehearsal arm ${arm} provenance`)
    }
    for (const condition of arm === 'B' ? ['F0'] : Object.keys(startupConditions)) {
      for (const path of loadPaths) {
        for (const network of startupNetworks) {
          const id = `${arm}-${condition}-${path === '/' ? 'root' : 'channel'}-${network}`
          const file = join(directory, id, 'results.json')
          if (!reports.delete(file)) throw new Error(`Missing rehearsal cell ${id}`)
          const result = JSON.parse(readFileSync(file, 'utf8'))
          const failures = checkStartupFaultReport(result)
          if (failures.length) throw new Error(`${id}: ${failures.join('; ')}`)
          if (result.arm !== arm || result.sourceSha !== pin.sha || result.imageDigest !== image ||
              startupCondition(result.startupFault) !== condition || result.summaries[0].pathLabel !== path ||
              result.summaries[0].network !== network) throw new Error(`Rehearsal cell identity differs for ${id}`)
        }
      }
    }
  }
  if (reports.size) throw new Error('Unexpected rehearsal cell reports')
}

function validCancelledFirstVisit(sample: Record<string, unknown>) {
  return sample.valid === true && Array.isArray(sample.cancelledFirstPageCalls) &&
    sample.cancelledFirstPageCalls.every(call => isRecord(call) &&
      typeof call.inFlightAtCancel === 'boolean' && typeof call.outcome === 'string' &&
      ['completed', 'aborted', 'failed', 'pending'].includes(call.outcome))
}

export function checkFirstPaintEligibility(results: readonly unknown[]): { ok: boolean; failures: string[] } {
  if (results.length === 0) return { ok: false, failures: ['No rehearsal results supplied'] }

  const failures: string[] = []
  for (const [index, result] of results.entries()) {
    const fail = (message: string) => failures.push(`Result ${index + 1}: ${message}`)
    if (!isRecord(result)) {
      fail('Expected a results object')
      continue
    }
    if (result.scenario === 'startup-fault' || Object.hasOwn(result, 'startupFaultRevision') || Object.hasOwn(result, 'startupFault')) {
      for (const failure of checkStartupFaultReport(result)) fail(failure)
      continue
    }
    // The default load report has no scenario field.
    const scenario = result.scenario === undefined ? 'load' : result.scenario
    const accessSwitchBack = typeof scenario === 'string' && isAccessSwitchBackScenario(scenario)
    if (!accessSwitchBack && scenario !== 'load' && scenario !== 'org-switch' &&
        scenario !== 'switch-back' && scenario !== 'channel-first-visit') {
      fail('Unknown first-paint scenario')
      continue
    }
    // Scan every recorded cell before interpreting its keys or validity counts.
    if (accessSwitchBack && hasAccessExposure(scenario, result)) {
      fail(`${scenario}: exposure_observed`)
      continue
    }
    const expectedKeys = expectedSummaryKeys(scenario, result.rttProfilesMs)
    if (!expectedKeys) fail(`${scenario} requires rttProfilesMs with non-negative integer RTTs`)
    const revoked = scenario === 'switch-back-revoked'
    const profiles = result.rttProfilesMs
    if (revoked) {
      if (result.arm !== 'after') fail(`${scenario} requires the after arm`)
      if (expectedKeys && (!Array.isArray(profiles) || profiles.length !== 1 || profiles[0] !== 0)) {
        fail(`${scenario} requires a single 0 ms RTT profile`)
      }
    } else if (accessSwitchBack) {
      if (result.arm !== 'before' && result.arm !== 'after') fail(`${scenario} requires the before or after arm`)
      if (expectedKeys && (!Array.isArray(profiles) || profiles.length !== 3 ||
          ![0, 80, 250].every((rtt) => profiles.includes(rtt)))) {
        fail(`${scenario} requires RTT profiles of 0, 80, and 250 ms`)
      }
    }
    if (!Array.isArray(result.summaries) || result.summaries.length === 0) {
      fail(`${scenario} requires non-empty summaries`)
      continue
    }
    const firstVisit = scenario === 'channel-first-visit'
    const scenarioOptions = firstVisit && isRecord(result.scenarioOptions) ? result.scenarioOptions : undefined
    const prefetch = firstVisit && (Object.hasOwn(result, 'arm') || (scenarioOptions && Object.hasOwn(scenarioOptions, 'arm')))
    if (prefetch && scenarioOptions?.requireAuthorLookup !== false) {
      fail('channel-first-visit prefetch requires requireAuthorLookup=false')
    }
    const cancelMode = scenarioOptions?.intentCancel
    const cancelled = cancelMode === 'move' || cancelMode === 'leave'
    if (cancelMode !== undefined && !cancelled) fail('channel-first-visit has an unknown cancellation mode')
    const needsCaptureData = scenario === 'load' || firstVisit
    const checkRawCounts = accessSwitchBack || needsCaptureData || Object.hasOwn(result, 'rawCells')
    const rawCells = isRecord(result.rawCells) ? result.rawCells : undefined
    if (firstVisit && !isRecord(result.channelFirstVisitSetup)) {
      fail('channel-first-visit requires channelFirstVisitSetup')
    }

    const keys = new Set<string>()
    for (const [cellIndex, summary] of result.summaries.entries()) {
      const key = isRecord(summary) ? summaryKey(scenario, summary) : undefined
      if (!isRecord(summary) || key === undefined) {
        fail(`${scenario} summary ${cellIndex + 1} has an unknown shape`)
        continue
      }
      if (keys.has(key)) fail(`${key}: duplicate summary`)
      keys.add(key)
      if (expectedKeys && !expectedKeys.has(key)) fail(`${key}: unexpected summary`)
      const { runs, validRuns } = summary
      if (typeof runs !== 'number' || !Number.isInteger(runs) || runs <= 0) {
        fail(`${key}: runs must be a positive integer`)
      } else if ((scenario !== 'load' || Object.hasOwn(summary, 'validRuns')) && validRuns !== runs) {
        fail(`${key}: expected all ${runs} runs valid, found ${typeof validRuns === 'number' ? validRuns : 'no valid run count'}`)
      }
      if (Object.hasOwn(summary, 'comparisonStatus') && summary.comparisonStatus !== 'eligible') {
        fail(`${key}: comparisonStatus must be eligible`)
      }
      if (accessSwitchBack) {
        if (summary.exposureObserved !== false) fail(`${key}: exposureObserved must be false`)
        checkProxySelfTest(result.delayProxy, key, fail)
      }
      if (revoked && summary.unavailableShownCount !== runs) {
        fail(`${key}: unavailableShownCount must match runs`)
      }
      if (!checkRawCounts) continue

      const samples = rawCells?.[key]
      if (!Array.isArray(samples) || samples.length !== runs || samples.length !== result.runsPerCell) {
        fail(`${key}: raw cell count must match runs and runsPerCell`)
        continue
      }
      if (accessSwitchBack) {
        for (const [sampleIndex, sample] of samples.entries()) {
          const runLabel = `${key}: raw run ${sampleIndex + 1}`
          if (!isRecord(sample) || sample.valid !== true) {
            fail(`${runLabel} must be valid`)
            continue
          }
          if (sample.exposureObserved !== false) fail(`${runLabel}: exposureObserved must be false`)
          if (scenario === 'switch-back-unconfirmed' && result.arm !== 'before' &&
              sample.rowPaintedBeforeSubscribed !== false) {
            fail(`${runLabel}: rowPaintedBeforeSubscribed must be false`)
          }
          if (revoked) {
            if (sample.rowPainted !== false) fail(`${runLabel}: rowPainted must be false`)
            if (typeof sample.targetFrames !== 'number' || !Number.isInteger(sample.targetFrames) || sample.targetFrames <= 0) {
              fail(`${runLabel} requires sampled targetFrames`)
            }
            if (sample.unavailableShown !== true) fail(`${runLabel} must show the unavailable state`)
          } else if (!Number.isFinite(sample.firstRowMs)) {
            fail(`${runLabel} requires finite firstRowMs`)
          }
        }
        continue
      }
      if (!needsCaptureData) continue

      // Load records only completed captures and has no explicit validity count.
      for (const [sampleIndex, sample] of samples.entries()) {
        const validCapture = isRecord(sample) && (cancelled ? validCancelledFirstVisit(sample)
          : Number.isFinite(sample.timelineVisibleMs) && (firstVisit
            ? sample.valid === true && sample.targetChannelMatched === true && Number.isFinite(sample.firstNamedRowMs)
            : Number.isFinite(sample.timelinePaintedMs)))
        if (!validCapture) {
          fail(`${key}: raw run ${sampleIndex + 1} has invalid capture data`)
        }
      }
    }
    if (expectedKeys) {
      for (const key of expectedKeys) {
        if (!keys.has(key)) fail(`${key}: missing summary`)
      }
    }
    if (rawCells) {
      for (const key of Object.keys(rawCells)) {
        if (!keys.has(key)) fail(`${key}: raw cell has no summary`)
      }
    }
  }
  return { ok: failures.length === 0, failures }
}

if (import.meta.main) {
  const paths = process.argv.slice(2)
  if (paths[0] === '--startup-rehearsal') {
    try {
      if (paths.length !== 2) throw new Error('Expected a rehearsal directory')
      checkStartupRehearsal(paths[1])
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  } else if (paths.length === 0) {
    console.error('Usage: node web/scripts/first-paint-eligibility.ts <results.json>...')
    process.exitCode = 1
  } else for (const path of paths) {
    try {
      const result: unknown = JSON.parse(readFileSync(path, 'utf8'))
      const { ok, failures } = checkFirstPaintEligibility([result])
      if (!ok) process.exitCode = 1
      for (const failure of failures) console.error(`${path}: ${failure}`)
    } catch (error) {
      console.error(`${path}: ${error instanceof Error ? error.message : String(error)}`)
      process.exitCode = 1
    }
  }
}
