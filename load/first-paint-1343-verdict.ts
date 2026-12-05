import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { firstPaintPercentile } from '../web/scripts/measure-stats.ts'
import type { ChannelFirstVisitRunMetrics } from '../web/scripts/first-paint-scenarios-summary.ts'
import { cells, phases, type Arm, type Cell } from './first-paint-1343-cells.ts'
import { PREFETCH_REQUIRE_AUTHOR_LOOKUP } from './first-paint-prefetch-config.ts'
import { capturedEvidence, checkLoad, summarizeTraffic, type Check } from './first-paint-1343-load.ts'
import { check1343Host } from './first-paint-1343-host-check.ts'
import { check1343Requests } from './first-paint-1343-evidence-checks.ts'
import { read1343Results, readJson, record, unexpectedReports, type Result1343 } from './first-paint-1343-results.ts'

type Pins = {
  beforeSha: string
  candidateSha: string
  harnessSha: string
  imageDigests: Record<Arm, string>
}

const settings = {
  requireAuthorLookup: PREFETCH_REQUIRE_AUTHOR_LOOKUP,
  warmupRuns: phases.formal.warmups,
  scenarioWarmupRunsPerProfile: phases.formal.warmups,
  runsPerCell: phases.formal.runs,
  requiredValidRunsPerCell: phases.formal.runs,
}

function readPins(value: unknown): Pins {
  const sha = (value: unknown) => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value)
  const digest = (value: unknown) => typeof value === 'string' && /^(?:[^\s@]+@)?sha256:[0-9a-f]{64}$/.test(value)
  if (!record(value) || !sha(value.beforeSha) || !sha(value.candidateSha) || value.beforeSha === value.candidateSha ||
      !sha(value.harnessSha) || !record(value.imageDigests) ||
      !digest(value.imageDigests.before) || !digest(value.imageDigests.after) ||
      value.imageDigests.before === value.imageDigests.after) {
    throw new Error('first-paint-1343-pins.json requires distinct full before/candidate SHAs, a full harness SHA and distinct arm image digests')
  }
  return value as Pins
}

function checkProvenance(results: readonly Result1343[], pins: Pins): Check {
  const failures: string[] = []
  let previous = -Infinity
  const reference = results.find(entry => entry.result)?.result
  for (const { invocation, result } of results) {
    if (!result) continue
    const { directory, arm } = invocation
    const expectedSha = arm === 'after' ? pins.candidateSha : pins.beforeSha
    if (result.sourceSha !== expectedSha || result.commit !== pins.harnessSha || result.imageDigest !== pins.imageDigests[arm]) {
      failures.push(`${directory} differs from the source, harness or image pins`)
    }
    const timestamp = typeof result.measuredAt === 'string' ? Date.parse(result.measuredAt) : NaN
    if (!Number.isFinite(timestamp) || timestamp <= previous) failures.push(`${directory} has a missing or out-of-order measuredAt`)
    if (Number.isFinite(timestamp)) previous = timestamp
    for (const field of ['dataset', 'channelFirstVisitSetup', 'host', 'proxy', 'postgresVersion', 'viewport', 'cdpThrottleProfile']) {
      if (result[field] == null || !isDeepStrictEqual(result[field], reference?.[field])) {
        failures.push(`${directory} has a missing or unmatched ${field}`)
      }
    }
  }
  return {
    id: 'recorded-run-pins', status: failures.length ? 'INCONCLUSIVE' : 'PASS',
    detail: failures.join('; ') || 'Source, harness, image digests, reported fixture, host and startup metadata, and measuredAt order agree.',
  }
}

function timings(values: readonly unknown[]) {
  const observed = values.filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return observed.length ? {
    count: observed.length,
    p50: firstPaintPercentile(observed, 50),
    p95: firstPaintPercentile(observed, 95),
  } : null
}

function armReport(entry: Result1343) {
  const samples = entry.samples ?? []
  const captured = samples.map(capturedEvidence)
  const evidence = captured.flatMap(item => item ? [item] : [])
  const pages = evidence.flatMap(run => run.pages)
  const authorLookups = samples.flatMap(run => Array.isArray(run?.apiCalls) ? run.apiCalls.filter(call =>
    call?.method === 'POST' && call.path === '/api/v1/orgs/{org}/message-authors') : [])
  const outcomes = { completed: 0, aborted: 0, failed: 0, pending: 0, inFlightAtCancel: 0 }
  for (const run of samples) {
    if (!Array.isArray(run?.cancelledFirstPageCalls)) continue
    for (const call of run.cancelledFirstPageCalls) {
      if (call?.outcome === 'completed' || call?.outcome === 'aborted' || call?.outcome === 'failed' || call?.outcome === 'pending') outcomes[call.outcome]++
      if (call?.inFlightAtCancel === true) outcomes.inFlightAtCancel++
    }
  }

  return {
    recorded: samples.length, valid: samples.filter(run => run?.valid === true).length,
    evidence,
    report: {
      evidenceRuns: evidence.length,
      traffic: summarizeTraffic(evidence),
      cancel: entry.invocation.cell.cancel ? outcomes : null,
      timingMs: {
        firstNamedRow: timings(samples.map(run => run?.firstNamedRowMs)),
        visibleRow: timings(samples.map(run => run?.timelineVisibleMs)),
        paintedRow: timings(samples.map(run => run?.timelinePaintedMs)),
        getStart: timings(pages.map(page => page.started)),
        getHeaders: timings(pages.map(page => page.headers)),
        getEnd: timings(pages.map(page => page.ended)),
        claim: timings(evidence.map(run => run.claimMs)),
        subscribe: timings(evidence.map(run => run.subscribeSentMs)),
        confirmation: timings(evidence.map(run => run.subscribedMs)),
        projection: timings(evidence.map(run => run.projectionMs)),
        authorLookupStart: timings(authorLookups.map(call => call.start)),
        authorLookupEnd: timings(samples.map(run => run?.authorsEndMs)),
        authorLag: timings(samples.map(run => run?.authorLag)),
        positioning: timings(evidence.map(run => run.positioningReleasedMs)),
        intentToAction: timings(evidence.map(run => run.intentToActionMs)),
      },
    },
  }
}

function comparePerformance(cell: Cell, before: ChannelFirstVisitRunMetrics[], after: ChannelFirstVisitRunMetrics[]) {
  return ([50, 95] as const).map(percentile => {
    const percentLimit = percentile === 50 && cell.rtt !== 0 ? 90 : 105
    // Eligibility has verified every sample before these percentiles are used.
    const baseline = firstPaintPercentile(before.map(run => run.firstNamedRowMs!), percentile)
    const candidate = firstPaintPercentile(after.map(run => run.firstNamedRowMs!), percentile)
    const ratio = baseline > 0 ? candidate / baseline : null
    // The harness rounds its percentiles to hundredths of a millisecond.
    const withinLimit = Math.round(candidate * 100) * 100 <= Math.round(baseline * 100) * percentLimit
    return { percentile, before: baseline, after: candidate, ratio, limit: percentLimit / 100, withinLimit }
  })
}

type Verdict = 'ADOPTION CANDIDATE' | 'NOT ADOPTED' | 'INCONCLUSIVE'

export function adoptionVerdict(checks: readonly Check[]): Verdict {
  if (checks.some(check => check.status === 'INCONCLUSIVE')) return 'INCONCLUSIVE'
  if (checks.length === 0 || checks.some(check => check.status !== 'PASS')) return 'NOT ADOPTED'
  return 'ADOPTION CANDIDATE'
}

function evaluate(results: readonly Result1343[], pins: Pins) {
  const checks: Check[] = [
    { id: 'safety-ci', status: 'PASS', detail: `Runner asserts green CI at ${pins.candidateSha}. The registered Safety coverage is reviewed in CI by the runner.` },
    checkProvenance(results, pins),
    check1343Host(results),
    ...check1343Requests(results),
  ]
  const cellReports = cells.map(cell => {
    const entries = results.filter(entry => entry.invocation.cell.id === cell.id)
    const before = entries.find(entry => entry.invocation.arm === 'before')!
    const after = entries.find(entry => entry.invocation.arm === 'after')!
    const baseline = armReport(before)
    const candidate = armReport(after)
    const failures = entries.flatMap(entry => entry.failures.map(failure => `${entry.invocation.arm}: ${failure}`))
    const cellChecks: Check[] = [{
      id: 'validity', status: failures.length ? 'INCONCLUSIVE' : 'PASS',
      detail: failures.join('; ') ||
        `Both arms have ${settings.requiredValidRunsPerCell}/${settings.runsPerCell} valid runs and pass current eligibility.`,
    }]
    const performance = !cell.cancel && !failures.length ? comparePerformance(cell, before.samples!, after.samples!) : null
    if (!cell.cancel && !cell.control && cell.purpose === 'primary' && performance) {
      for (const result of performance) {
        cellChecks.push({
          id: `named-row-p${result.percentile}`,
          status: result.ratio === null ? 'UNVERIFIABLE' : result.withinLimit ? 'PASS' : 'FAIL',
          detail: `${result.after} / ${result.before} ms = ${result.ratio ?? 'undefined'} (limit ×${result.limit.toFixed(2)})`,
        })
      }
    }
    if (cell.purpose !== 'reference') {
      if (baseline.evidence.length !== baseline.recorded || candidate.evidence.length !== candidate.recorded) {
        cellChecks.push({
          id: 'load-evidence', status: 'UNVERIFIABLE',
          detail: `Complete request and timing evidence: before ${baseline.evidence.length}/${baseline.recorded}, after ${candidate.evidence.length}/${candidate.recorded}.`,
        })
      } else if (!failures.length) {
        cellChecks.push(...checkLoad(cell, baseline.evidence, candidate.evidence))
      }
    }
    checks.push(...cellChecks.map(check => ({ ...check, id: `${cell.id}/${check.id}` })))
    return {
      ...cell, checks: cellChecks,
      performance: performance?.map(({ limit, withinLimit, ...comparison }) => ({
        ...comparison, limit: cell.purpose === 'primary' ? limit : null,
      })) ?? null,
      before: { recorded: baseline.recorded, valid: baseline.valid, ...baseline.report },
      after: { recorded: candidate.recorded, valid: candidate.valid, ...candidate.report },
    }
  })
  const selectionRates = Object.fromEntries((['before', 'after'] as const).map(arm => {
    const out = { runs: 0, evidenceRuns: 0, qualifyingRuns: 0, fastRuns: 0, unknownRuns: 0, hitRuns: 0, missRuns: 0 }
    for (const cell of cellReports) {
      if (cell.cancel || cell.lead !== 50) continue
      out.runs += cell[arm].recorded
      const entry = results.find(entry => entry.invocation.cell.id === cell.id && entry.invocation.arm === arm)
      for (const sample of entry?.samples ?? []) {
        const run = capturedEvidence(sample)
        if (!run) continue
        out.evidenceRuns++
        if (run.qualified) out.qualifyingRuns++
        if (run.fast) out.fastRuns++
        if (run.unknown) out.unknownRuns++
        if (run.hits) out.hitRuns++
        if (run.misses) out.missRuns++
      }
    }
    const fraction = (n: number) => out.evidenceRuns === out.runs && out.runs > 0 ? n / out.runs : null
    return [arm, { ...out, hitRate: fraction(out.hitRuns), missRate: fraction(out.missRuns), qualificationRate: fraction(out.qualifyingRuns) }]
  }))
  return { verdict: adoptionVerdict(checks), pins, settings, checks, cells: cellReports, selectionRates }
}

type Score = ReturnType<typeof evaluate>
type Refusal = { verdict: 'INCONCLUSIVE'; refused: string }

export function verdict1343(directory: string, ciGreen: string | undefined): Score | Refusal {
  try {
    const pins = readPins(readJson(join(directory, 'first-paint-1343-pins.json')))
    if (ciGreen !== pins.candidateSha) throw new Error('--ci-green must match the pinned candidate SHA')
    const unexpected = unexpectedReports(directory, 'formal')
    if (unexpected.length) throw new Error(`Unexpected results.json directories: ${unexpected.join(', ')}`)
    const results = read1343Results(directory, 'formal')
    const wrongCandidate = results.find(entry => entry.result && entry.invocation.arm === 'after' &&
      entry.result.sourceSha !== pins.candidateSha)
    if (wrongCandidate) throw new Error(`${wrongCandidate.invocation.directory}: after-arm sourceSha differs from the CI-green candidate SHA`)
    return evaluate(results, pins)
  } catch (error) {
    return { verdict: 'INCONCLUSIVE', refused: error instanceof Error ? error.message : String(error) }
  }
}

function markdown(report: Score | Refusal) {
  const heading = `# #1343 formal verdict\n\n**${report.verdict}**\n`
  if ('refused' in report) return heading + `\nEvaluation refused. ${report.refused}\n`
  const { requireAuthorLookup, warmupRuns, scenarioWarmupRunsPerProfile, runsPerCell, requiredValidRunsPerCell } = report.settings
  const lines = [
    heading, `Before \`${report.pins.beforeSha}\`, candidate \`${report.pins.candidateSha}\`, harness \`${report.pins.harnessSha}\`.\n`,
    `Both arms use ${warmupRuns} startup warm-up navigations and ${scenarioWarmupRunsPerProfile} scenario warm-ups per cell. ` +
      `Each cell requires ${requiredValidRunsPerCell}/${runsPerCell} valid runs with \`requireAuthorLookup=${requireAuthorLookup}\`.\n`,
    '## Primary criteria', '',
    ...report.checks.map(check => `- **${check.status}** \`${check.id}\` — ${check.detail}`),
    '', '## Cells', '',
    '| Cell | Use | Valid before / after | Named-row p50 ratio | Named-row p95 ratio |',
    '|---|---|---|---|---|',
    ...report.cells.map(cell =>
      `| ${cell.id} | ${cell.purpose} | ${cell.before.valid}/${cell.before.recorded}, ${cell.after.valid}/${cell.after.recorded} | ${cell.performance?.[0].ratio ?? '—'} | ${cell.performance?.[1].ratio ?? '—'} |`),
    '', '## 50 ms selections', '',
    '| Arm | Captured / recorded | Qualified runs | Fast runs | Unknown runs | Hits | Misses | Hit rate |',
    '|---|---|---|---|---|---|---|---|',
    ...Object.entries(report.selectionRates).map(([arm, row]) =>
      `| ${arm} | ${row.evidenceRuns}/${row.runs} | ${row.qualifyingRuns} | ${row.fastRuns} | ${row.unknownRuns} | ${row.hitRuns} | ${row.missRuns} | ${row.hitRate ?? '—'} |`),
    '', 'Rates use all recorded selections as their denominator, including unknown and disabled controls. The counts and timing percentiles for each arm and cell are in verdict.json.', '',
  ]
  return lines.join('\n')
}

if (import.meta.main) {
  const directory = process.argv[2]
  if (!directory || directory.startsWith('-')) {
    console.error('Usage: node load/first-paint-1343-verdict.ts <formal dir> --ci-green <sha>')
    process.exitCode = 1
  } else {
    let report: Score | Refusal
    try {
      const { values } = parseArgs({ args: process.argv.slice(3), options: { 'ci-green': { type: 'string' } } })
      report = verdict1343(directory, values['ci-green'])
    } catch (error) {
      report = { verdict: 'INCONCLUSIVE', refused: String(error) }
    }
    writeFileSync(join(directory, 'verdict.json'), JSON.stringify(report, null, 2) + '\n')
    writeFileSync(join(directory, 'verdict.md'), markdown(report))
    console.log(report.verdict)
  }
}
