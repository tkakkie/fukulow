import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { measuredCpus } from '../../../load/harness-core/frequency-layout.ts'
import { tctl, thermalSample, validCounters, validKHz } from '../../../load/harness-core/thermal.ts'
import { appendRecord, stamp, type Stamp } from './artifacts.ts'

export const samplePeriodMs = 5_000
export const maxGapMs = 15_000
const maxWaitMs = 1_200_000
const maxTctl = 50

export type Window = { start: Stamp; end: Stamp }
type CompetingJob = Stamp & { cpu: number; evidence: string }
export type Reject = { reason: 'wrong-cpu-mask' | 'competing-job' | 'telemetry-gap'; evidence: string }

export function parseCompetition(text: string): CompetingJob[] {
  if (text && !text.endsWith('\n')) throw new Error('Incomplete competing-job log line')
  return text.trim().split('\n').filter(Boolean).map(line => {
    const item = JSON.parse(line) as Partial<CompetingJob> | null
    if (!item || typeof item.cpu !== 'number' || !Number.isInteger(item.cpu) || item.cpu < 0 || item.cpu > 15 ||
        typeof item.monoMs !== 'number' || !Number.isFinite(item.monoMs) ||
        item.monoMs < 0 || typeof item.utc !== 'string' || !Number.isFinite(Date.parse(item.utc)) ||
        typeof item.evidence !== 'string' || !item.evidence.trim()) throw new Error('Invalid competing-job log line')
    return { cpu: item.cpu, monoMs: item.monoMs, utc: item.utc, evidence: item.evidence }
  })
}

export function externalReasons(window: Window, ticks: number[], competing: CompetingJob[]): Reject[] {
  const { start: { monoMs: start }, end: { monoMs: end } } = window
  const sorted = [...ticks].sort((a, b) => a - b)
  const within = sorted.filter(tick => tick >= start && tick <= end)
  const before = sorted.findLast(tick => tick < start)
  const after = sorted.find(tick => tick > end)
  const chain = [before, ...within, after].filter(tick => tick !== undefined)
  const reasons: Reject[] = []
  if (before === undefined || after === undefined) {
    reasons.push({ reason: 'telemetry-gap', evidence: `Missing usable telemetry at an edge of monotonic window ${start} to ${end} ms` })
  }
  for (let i = 1; i < chain.length; i++) {
    if (chain[i] - chain[i - 1] > maxGapMs) {
      reasons.push({ reason: 'telemetry-gap', evidence: `No usable sample between monotonic ms ${chain[i - 1]} and ${chain[i]}` })
    }
  }
  for (const job of competing) {
    if (measuredCpus.includes(job.cpu) && job.monoMs >= start && job.monoMs <= end) {
      reasons.push({ reason: 'competing-job', evidence: JSON.stringify(job) })
    }
  }
  return reasons
}

export function createObserver(out: string) {
  const good: number[] = []
  let failure: unknown
  const sample = () => {
    const time = stamp()
    const thermal = thermalSample(new Date(time.utc))
    const runnable = readFileSync('/proc/loadavg', 'utf8').split(' ')[3]
    const temperature = tctl(thermal)
    const usable = Number.isFinite(temperature) && /^\d+\/\d+$/.test(runnable) &&
      measuredCpus.every(cpu => validKHz(thermal.avgFreqKHz[cpu]) && validCounters(thermal.procStat?.[cpu]))
    appendRecord(join(out, 'host.jsonl'), { ...time, ...thermal, runnable, usable })
    if (usable) good.push(time.monoMs)
    return { temperature, monoMs: time.monoMs, usable }
  }
  const take = () => {
    try { return sample() } catch (error) {
      appendRecord(join(out, 'host.jsonl'), { ...stamp(), error: String(error), usable: false })
      return { temperature: null, monoMs: stamp().monoMs, usable: false }
    }
  }
  return {
    async condition() {
      let consecutive = 0
      const deadline = stamp().monoMs + maxWaitMs
      while (stamp().monoMs <= deadline) {
        const tick = take()
        if (tick.monoMs > deadline) break
        consecutive = tick.usable && tick.temperature !== null && tick.temperature <= maxTctl ? consecutive + 1 : 0
        if (consecutive === 3) return
        await delay(samplePeriodMs)
      }
      throw new Error('Start-temperature conditioning timed out')
    },
    watch() {
      // Keep the final conditioning sample to bracket the opening edge.
      good.splice(0, Math.max(0, good.length - 1))
      failure = undefined
      const timer = setInterval(() => {
        try { take() } catch (error) { failure ??= error }
      }, samplePeriodMs)
      return () => {
        clearInterval(timer)
        if (failure) throw failure
      }
    },
    boundary: take,
    reasons(window: Window) {
      return externalReasons(window, good, parseCompetition(readFileSync(join(out, 'competing-jobs.jsonl'), 'utf8')))
    },
  }
}
