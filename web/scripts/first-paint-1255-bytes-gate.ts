// Run on both #1255 arms after rehearsal and again before comparing formal results.
import { readFileSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import {
  bodyByteFields,
  isBodyByteSize,
  isFirstVisitMessageAuthorsCall,
  isFirstVisitTimelineCall,
  summarizeFirstVisitBodyBytes,
  totalFirstVisitBodyBytes,
  type ApiCallWithBodyBytes,
  type FirstVisitBodyByteRun,
} from './first-paint-channel-first-visit-sizes.ts'

type Fail = (message: string) => void

const arms = [
  { name: 'before', sha: '5a58456ff102c697705736a6afb32733ff639600' },
  { name: 'after', sha: '4b6171da97ce1ac9e790abd6b3666db569b78f1f' },
] as const
const requiredCells = [0, 80, 250].map((rtt) => `channel-first-visit|rtt-${rtt}ms|warm`)

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function checkRun(value: unknown, index: number, fail: Fail): (FirstVisitBodyByteRun & { valid: boolean }) | undefined {
  if (!isRecord(value) || typeof value.run !== 'number' || !Number.isInteger(value.run) ||
      typeof value.valid !== 'boolean' || !Array.isArray(value.apiCalls)) {
    fail(`raw run ${index + 1}: expected a run number, valid flag, and apiCalls array`)
    return
  }

  const apiCalls: ApiCallWithBodyBytes[] = []
  for (const [index, call] of value.apiCalls.entries()) {
    if (!isRecord(call) || typeof call.method !== 'string' || typeof call.path !== 'string') {
      fail(`run ${value.run}, call ${index + 1}: expected a method and path`)
      continue
    }
    const { method, path } = call
    const endpoint = { method, path }
    if (!isFirstVisitTimelineCall(endpoint) && !isFirstVisitMessageAuthorsCall(endpoint)) continue

    const measured: ApiCallWithBodyBytes = { ...endpoint }
    for (const field of bodyByteFields) {
      const size = call[field]
      if (isBodyByteSize(size)) measured[field] = size
      else fail(`run ${value.run}, call ${index + 1} (${method} ${path}): missing or invalid ${field}`)
    }
    apiCalls.push(measured)
  }

  if (!apiCalls.some(isFirstVisitTimelineCall)) fail(`run ${value.run}: missing Timeline read`)
  const total = totalFirstVisitBodyBytes(apiCalls)
  const recorded = isRecord(value.timelineAndAuthorsBodyBytes) ? value.timelineAndAuthorsBodyBytes : {}
  for (const field of bodyByteFields) {
    if (!isBodyByteSize(recorded[field])) {
      fail(`run ${value.run}: missing or invalid timelineAndAuthorsBodyBytes.${field}`)
    } else if (recorded[field] !== total?.[field]) {
      fail(`run ${value.run}: timelineAndAuthorsBodyBytes.${field} disagrees with call records`)
    }
  }
  return { run: value.run, valid: value.valid, apiCalls, timelineAndAuthorsBodyBytes: total }
}

function checkCell(runs: unknown, summary: Record<string, unknown> | undefined, runsPerCell: unknown, fail: Fail) {
  if (!Array.isArray(runs) || runs.length === 0) {
    fail('expected non-empty raw runs')
    return
  }
  if (!summary) fail('missing summary')
  if (runs.length !== runsPerCell) fail('runsPerCell disagrees with raw run count')
  if (summary && runs.length !== summary.runs) fail('summary.runs disagrees with raw run count')
  const valid = runs.flatMap((run, index) => {
    const sample = checkRun(run, index, fail)
    return sample?.valid ? [sample] : []
  })
  if (valid.length === 0) fail('expected at least one valid run')
  if (!summary) return
  if (summary.validRuns !== valid.length) fail('summary.validRuns disagrees with raw runs')
  if (!isRecord(summary.apiBodyBytes)) {
    fail('missing apiBodyBytes summary')
    return
  }

  const expected = summarizeFirstVisitBodyBytes(valid)
  for (const endpoint of ['timeline', 'messageAuthors', 'timelineAndAuthors'] as const) {
    const observed = summary.apiBodyBytes[endpoint]
    const expectedSizes = expected[endpoint]
    if (!isRecord(observed)) {
      fail(`missing apiBodyBytes.${endpoint} summary`)
      continue
    }
    if ('runCount' in expectedSizes && observed.runCount !== expectedSizes.runCount) {
      fail(`apiBodyBytes.${endpoint}.runCount must be ${expectedSizes.runCount} based on valid run call records`)
    }
    if (!isDeepStrictEqual(observed.missingRuns, expectedSizes.missingRuns)) {
      fail(`apiBodyBytes.${endpoint}.missingRuns disagrees with valid run call records`)
    }
    for (const field of bodyByteFields) {
      if (!isDeepStrictEqual(observed[field], expectedSizes[field])) {
        fail(`apiBodyBytes.${endpoint}.${field} disagrees with call records`)
      }
    }
  }
}

export function check1255ByteCompleteness(results: readonly { path: string; report: unknown }[]): string[] {
  if (results.length < 2) return ['Supply results.json files for both arms.']
  const failures: string[] = []
  let harness: { path: string; commit: string } | undefined
  const coverage = { before: new Map<string, string>(), after: new Map<string, string>() }
  for (const { path, report } of results) {
    const fail = (message: string) => failures.push(`${path}: ${message}`)
    if (!isRecord(report) || report.scenario !== 'channel-first-visit') {
      fail('expected a channel-first-visit results object')
      continue
    }

    const sourceSha = typeof report.sourceSha === 'string' ? report.sourceSha : ''
    const arm = arms.find(({ sha }) => sourceSha === sha)
    if (sourceSha.trim() === '') fail('missing sourceSha (top-level sourceSha)')
    else if (!arm) fail(`unknown sourceSha ${JSON.stringify(sourceSha)} for #1255`)

    if (typeof report.commit !== 'string' || report.commit.trim() === '') {
      fail('missing harness commit (top-level commit)')
    } else if (!harness) {
      harness = { path, commit: report.commit }
    } else if (harness.commit !== report.commit) {
      fail(`harness commit ${report.commit} differs from ${harness.commit} in ${harness.path}`)
    }

    if (!isRecord(report.rawCells) || Object.keys(report.rawCells).length === 0 || !Array.isArray(report.summaries)) {
      fail('expected non-empty rawCells and a summaries array')
      continue
    }
    const summaries = new Map<string, Record<string, unknown>>()
    for (const summary of report.summaries) {
      if (!isRecord(summary) || summary.scenario !== report.scenario || typeof summary.network !== 'string' || summary.cache !== 'warm') {
        fail('invalid channel-first-visit summary')
        continue
      }
      const key = `${report.scenario}|${summary.network}|${summary.cache}`
      if (summaries.has(key)) fail(`${key}: duplicate summary`)
      if (!Object.hasOwn(report.rawCells, key)) fail(`${key}: missing raw cell`)
      summaries.set(key, summary)
    }
    for (const [key, runs] of Object.entries(report.rawCells)) {
      if (arm) {
        const cells = coverage[arm.name]
        const previousPath = cells.get(key)
        if (previousPath !== undefined) fail(`${key}: duplicate cell for ${arm.name} arm (${arm.sha.slice(0, 8)}), already covered by ${previousPath}`)
        else cells.set(key, path)
      }
      checkCell(runs, summaries.get(key), report.runsPerCell, (message) => fail(`${key}: ${message}`))
    }
  }
  for (const { name, sha } of arms) {
    for (const key of requiredCells) {
      if (!coverage[name].has(key)) failures.push(`${name} arm (${sha.slice(0, 8)}), ${key}: missing cell`)
    }
  }
  return failures
}

if (import.meta.main) {
  const paths = process.argv.slice(2)
  if (paths.length < 2) {
    console.error('Usage: node web/scripts/first-paint-1255-bytes-gate.ts <before/results.json> <after/results.json> [<results.json>...]')
    process.exitCode = 1
  } else {
    try {
      const results = paths.map((path) => {
        try {
          const report: unknown = JSON.parse(readFileSync(path, 'utf8'))
          return { path, report }
        } catch (error) {
          throw new Error(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      })
      const failures = check1255ByteCompleteness(results)
      if (failures.length > 0) {
        for (const failure of failures) console.error(failure)
        process.exitCode = 1
      } else {
        console.log(`#1255 byte capture complete for ${paths.length} results files.`)
      }
    } catch (error) {
      console.error(error instanceof Error ? error.message : String(error))
      process.exitCode = 1
    }
  }
}
