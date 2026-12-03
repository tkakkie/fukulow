import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { checkFirstPaintEligibility } from '../web/scripts/first-paint-eligibility.ts'
import type { ChannelFirstVisitRunMetrics } from '../web/scripts/first-paint-scenarios-summary.ts'
import { cellInvocations, phases, type Phase } from './first-paint-1343-cells.ts'
import { prefetchHostFilename } from './first-paint-1343-host-record.ts'

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'))
}

export type Invocation = ReturnType<typeof cellInvocations>[number]

export function unexpectedReports(directory: string, phase: Phase): string[] {
  if (!existsSync(directory)) return []
  const expected = new Set(cellInvocations(phase).map(invocation => invocation.directory))
  return readdirSync(directory).filter(name => !expected.has(name) && existsSync(join(directory, name, 'results.json')))
}

export function read1343Results(directory: string, phase: Phase) {
  return cellInvocations(phase).map(invocation => {
    const path = join(directory, invocation.directory, 'results.json')
    let hostRun: unknown
    try { hostRun = readJson(join(directory, invocation.directory, prefetchHostFilename)) } catch { /* Missing or malformed host evidence. */ }
    try {
      const result = readJson(path)
      if (!record(result)) throw new Error('Expected a results object')
      return { ...check1343Result(result, invocation, phase), hostRun }
    } catch (error) {
      return { invocation, result: null, samples: null, failures: [String(error)], hostRun }
    }
  })
}

export type Result1343 = ReturnType<typeof read1343Results>[number]

export function check1343Result(result: Record<string, unknown>, invocation: Invocation, phase: Phase) {
  const { cell, arm } = invocation
  const { runs, warmups } = phases[phase]
  const { failures } = checkFirstPaintEligibility([result])
  // The current gate also implements the pinned rev-2 per-cancel-run outcome schema.
  const options = result.scenarioOptions
  if (result.scenario !== 'channel-first-visit' || result.arm !== arm ||
      !Array.isArray(result.rttProfilesMs) || result.rttProfilesMs.length !== 1 || result.rttProfilesMs[0] !== cell.rtt ||
      !record(options) || options.arm !== arm || options.intentDelayMs !== cell.lead ||
      options.intentCancel !== cell.cancel || options.intentControl !== cell.control || options.requireAuthorLookup !== true) {
    failures.push('Result identity differs from the frozen cell')
  }
  if (result.runsPerCell !== runs || result.warmupRuns !== warmups || result.scenarioWarmupRunsPerProfile !== warmups) {
    failures.push(`Expected ${runs} recorded runs and ${warmups} warm-ups`)
  }
  const key = `channel-first-visit|rtt-${cell.rtt}ms|warm`
  const samples: unknown = record(result.rawCells) ? result.rawCells[key] : undefined
  if (!Array.isArray(samples) || samples.length !== runs ||
      !samples.every((sample, index) => record(sample) && sample.run === index + 1 && sample.valid === true)) {
    failures.push(`Expected ${runs}/${runs} valid recorded runs in order`)
  }
  return { invocation, result, samples: Array.isArray(samples) ? samples as ChannelFirstVisitRunMetrics[] : null, failures }
}
