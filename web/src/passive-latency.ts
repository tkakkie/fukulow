const SAMPLE_WINDOW_MS = 15_000
const SLOW_MS = 60
const SAMPLE_COUNT = 3

/** A recent lower bound on the header wait of existing foreground reads. */
export function createPassiveLatency(now = () => performance.now()) {
  let epoch = 0
  const samples: { at: number; ms: number }[] = []
  return {
    get epoch() { return epoch },
    observe(startedEpoch: number, at: number, ms: number) {
      if (epoch !== startedEpoch || at <= now() - SAMPLE_WINDOW_MS) return
      samples.push({ at, ms })
      samples.sort((a, b) => a.at - b.at)
      if (samples.length > SAMPLE_COUNT) samples.shift()
    },
    status() {
      const recent = samples.filter(sample => sample.at > now() - SAMPLE_WINDOW_MS)
      if (recent.some(sample => sample.ms <= SLOW_MS)) return 'fast'
      return recent.length === SAMPLE_COUNT ? 'qualified' : 'unknown'
    },
    reset() { epoch++; samples.length = 0 },
  } as const
}

export type PassiveLatency = ReturnType<typeof createPassiveLatency>
