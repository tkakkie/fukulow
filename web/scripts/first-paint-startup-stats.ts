import { nearestRank } from './measure-stats.ts'
import { STARTUP_REACH_CAP_MS } from './first-paint-startup-screen.ts'

export function cappedStartupTimes(values: Array<number | null>) {
  const observed = values.filter((value): value is number => value !== null)
  const censoredCount = values.length - observed.length
  const capped = values.map((value) => value ?? STARTUP_REACH_CAP_MS)
  function percentile(rank: number) {
    return capped.length ? nearestRank(capped, rank) : null
  }
  const p50 = percentile(50)
  const p90 = percentile(90)
  const p95 = percentile(95)
  const max = percentile(100)
  const lowerBound = (value: number | null) => censoredCount > 0 && value === STARTUP_REACH_CAP_MS
  return {
    observed: observed.length, censoredCount, p50, p90, p95, max,
    lowerBound: { p50: lowerBound(p50), p90: lowerBound(p90), p95: lowerBound(p95), max: lowerBound(max) },
  }
}
