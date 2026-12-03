import { isAbsolute, basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { sets796 } from './harness-core/frequency-layout.ts'
import { maxLoad15 } from './launcher/launcher.ts'
import { parseHostBusy } from './launcher/host-busy.ts'
import { record, type Result1343 } from './first-paint-1343-results.ts'
import type { Check } from './first-paint-1343-load.ts'

import type { Affinity, HostBoundary, Placement } from './first-paint-1343-host-record.ts'

const id = 'browser-and-host-conditions'
const instant = (value: unknown) => typeof value === 'string' ? Date.parse(value) : NaN
const positive = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const present = (v: unknown) => typeof v === 'string' && v.trim().length > 0

function affinity(value: unknown): value is Affinity {
  return record(value) && positive(value.pid) && Array.isArray(value.cpus) && value.cpus.length > 0 &&
    value.cpus.every((cpu, i, cpus) => Number.isSafeInteger(cpu) && cpu >= 0 && (i === 0 || cpus[i - 1] < cpu))
}

function placement(value: unknown): value is Record<keyof Placement, Affinity> {
  return record(value) && affinity(value.browser) && affinity(value.app) && affinity(value.postgres) &&
    new Set([value.browser.pid, value.app.pid, value.postgres.pid]).size === 3
}

function boundary(value: unknown): value is HostBoundary & { busy: NonNullable<HostBoundary['busy']> } {
  if (!record(value) || !Number.isFinite(instant(value.at)) || !record(value.idle) || !record(value.busy)) return false
  const { idle, busy } = value
  return typeof idle.load15 === 'number' && Number.isFinite(idle.load15) && idle.load15 >= 0 &&
    Array.isArray(idle.foreignContainers) && idle.foreignContainers.every(present) &&
    Array.isArray(idle.workers) && idle.workers.every(positive) &&
    typeof busy.path === 'string' && isAbsolute(busy.path) && basename(busy.path) === 'HOST-BUSY' &&
    present(busy.job) && present(busy.session) &&
    (busy.present === false && busy.marker === null ||
      busy.present === true && record(busy.marker) && typeof busy.marker.text === 'string' && present(busy.marker.identity))
}

function owned(busy: NonNullable<HostBoundary['busy']>) {
  const claim = busy.marker && parseHostBusy(busy.marker.text)
  return claim?.session === busy.session && claim.jobs.includes(busy.job)
}

function observeHost({ invocation, result, hostRun }: Result1343) {
  const run = hostRun
  if (!result || !record(run) || run.version !== 1 || !record(run.run)) return
  const identity = run.run
  if (!['measuredAt', 'commit', 'sourceSha', 'imageDigest', 'arm'].every(key => present(result[key]) && result[key] === identity[key]) ||
      !record(run.browser) || typeof run.browser.version !== 'string' || !/^\d+\.\d+\.\d+\.\d+$/.test(run.browser.version) ||
      typeof run.browser.product !== 'string' || !/^(Chrome|HeadlessChrome|Chromium)\//.test(run.browser.product) ||
      run.browser.product !== `${run.browser.product.split('/')[0]}/${run.browser.version}` ||
      typeof run.browser.revision !== 'string' || !/^@[0-9a-f]{40}$/.test(run.browser.revision) ||
      !boundary(run.before) || !boundary(run.after) ||
      !(instant(run.before.at) <= instant(result.measuredAt) && instant(result.measuredAt) <= instant(run.after.at)) ||
      !record(run.placement) || !placement(run.placement.before) || !placement(run.placement.after)) return

  const failures: string[] = []
  const b = run.before.busy, a = run.after.busy
  if (!owned(b) || !owned(a) || !isDeepStrictEqual(b, a)) failures.push('HOST-BUSY ownership')
  for (const { idle } of [run.before, run.after]) {
    if (idle.load15 >= maxLoad15 || idle.workers!.length || idle.foreignContainers!.length) failures.push('idle check')
  }
  const before = run.placement.before, after = run.placement.after
  if (!isDeepStrictEqual(before, after) ||
      !isDeepStrictEqual(before.browser.cpus, sets796.client) ||
      !isDeepStrictEqual(before.app.cpus, sets796.server) ||
      !isDeepStrictEqual(before.postgres.cpus, sets796.server)) failures.push('effective CPU placement')
  // Placement is checked against the registered sets above, so a single-run violation is a FAIL, not a mismatch.
  const conditions = [run.browser, b.path]
  return { conditions, failures: failures.map(reason => `${invocation.directory}: ${reason}`) }
}

export function check1343Host(results: readonly Result1343[]): Check {
  const observations = results.map(observeHost)
  const reference = observations.find(observation => observation)?.conditions
  const gaps = results.flatMap(({ invocation }, i) => !observations[i] ||
    !isDeepStrictEqual(reference, observations[i]?.conditions) ? [invocation.directory] : [])
  if (!reference || gaps.length) return { id, status: 'UNVERIFIABLE', detail: `Missing, malformed or inconsistent run records: ${gaps.join(', ')}` }
  const failures = observations.flatMap(observation => observation?.failures ?? [])
  return {
    id, status: failures.length ? 'FAIL' : 'PASS',
    detail: failures.join(', ') || 'Chromium version and build agree. Both boundaries record the registered CPU placement, idle host and launcher HOST-BUSY ownership.',
  }
}
