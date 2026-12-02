// Resource Timing uses the same navigation clock for cache hits and network loads.
import { firstPaintPercentile } from './measure-stats.ts'

export const WASM_INIT_MARK = 'fukulow:wasm:init-resolved'

export function wasmInitDuration(markMs?: number, responseEndMs?: number): number | null {
  if (markMs === undefined || responseEndMs === undefined || !Number.isFinite(markMs) ||
      !Number.isFinite(responseEndMs) || responseEndMs <= 0 || markMs < responseEndMs) return null
  return markMs - responseEndMs
}

export function summarizeWasmInit(values: ReadonlyArray<number | null | undefined>) {
  const observed = values.filter((value): value is number => value != null)
  const percentile = (rank: number) => observed.length ? firstPaintPercentile(observed, rank) : null
  return { observed: observed.length, p50: percentile(50), p95: percentile(95) }
}
