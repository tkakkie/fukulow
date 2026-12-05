import type { StartupAttempt } from './first-paint-startup-cells.ts'
import { MAX_NAVIGATION_REPLACEMENTS, SCORED_NAVIGATIONS } from './first-paint-startup-cells.ts'

type PairArm = 'A' | 'A′'
type PairAttempt = StartupAttempt & { interleaveIndex?: number }

export async function interleaveStartupF0(first: PairArm, navigate: (arm: PairArm, run: number) => Promise<StartupAttempt>) {
  const attempts: Record<PairArm, PairAttempt[]> = { A: [], 'A′': [] }
  const order: PairArm[] = first === 'A' ? ['A', 'A′'] : ['A′', 'A']
  let index = 0
  for (let pair = 0; pair < SCORED_NAVIGATIONS; pair++) {
    for (const arm of order) {
      const runs = attempts[arm]
      let valid = false
      while (!valid && runs.length - pair <= MAX_NAVIGATION_REPLACEMENTS) {
        const result = await navigate(arm, runs.length + 1)
        runs.push({ ...result, interleaveIndex: ++index })
        valid = result.validityFailures.length === 0
      }
      if (!valid) return { complete: false, attempts }
    }
  }
  return { complete: true, attempts }
}

export function checkStartupF0Interleave(a: PairAttempt[], staged: PairAttempt[], first: PairArm) {
  const merged = [
    ...a.map((run) => ({ ...run, arm: 'A' as const })),
    ...staged.map((run) => ({ ...run, arm: 'A′' as const })),
  ].sort((left, right) => (left.interleaveIndex ?? 0) - (right.interleaveIndex ?? 0))
  let next = first
  const valid = { A: 0, 'A′': 0 }
  for (const [index, run] of merged.entries()) {
    if (run.arm !== next || run.interleaveIndex !== index + 1) return false
    if (!run.validityFailures.length) {
      valid[next]++
      next = next === 'A' ? 'A′' : 'A'
    }
  }
  return valid.A === SCORED_NAVIGATIONS && valid['A′'] === SCORED_NAVIGATIONS
}
