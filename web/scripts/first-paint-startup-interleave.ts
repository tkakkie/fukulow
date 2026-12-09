import { MAX_NAVIGATION_REPLACEMENTS, SCORED_NAVIGATIONS, type StartupAttempt } from './first-paint-startup-cells.ts'
import type { StartupArm } from './first-paint-startup-plan.ts'

type GroupAttempts = Partial<Record<StartupArm, StartupAttempt[]>>

export async function interleaveStartupGroup(order: StartupArm[], navigate: (arm: StartupArm, run: number) => Promise<StartupAttempt>) {
  const attempts: GroupAttempts = Object.fromEntries(order.map((arm) => [arm, []]))
  let index = 0
  for (let sample = 0; sample < SCORED_NAVIGATIONS; sample++) {
    for (const arm of order) {
      const runs = attempts[arm]!
      let valid = false
      while (!valid && runs.length - sample <= MAX_NAVIGATION_REPLACEMENTS) {
        const result = await navigate(arm, runs.length + 1)
        runs.push({ ...result, interleaveIndex: ++index })
        valid = result.validityFailures.length === 0
      }
      if (!valid) return { complete: false, attempts }
    }
  }
  return { complete: true, attempts }
}

export function checkStartupInterleave(attempts: GroupAttempts, order: StartupArm[]) {
  if (Object.keys(attempts).length !== order.length || order.some((arm) => !attempts[arm])) return false
  const merged = order.flatMap((arm) => attempts[arm]!.map((run) => ({ run, arm })))
    .sort((left, right) => (left.run.interleaveIndex ?? 0) - (right.run.interleaveIndex ?? 0))
  let valid = 0
  const failures = new Map<StartupArm, number>()
  for (const [index, { run, arm }] of merged.entries()) {
    if (valid === order.length * SCORED_NAVIGATIONS || arm !== order[valid % order.length] ||
        run.interleaveIndex !== index + 1) return false
    if (!run.validityFailures.length) valid++
    else {
      const replacements = (failures.get(arm) ?? 0) + 1
      if (replacements > MAX_NAVIGATION_REPLACEMENTS) return false
      failures.set(arm, replacements)
    }
  }
  return valid === order.length * SCORED_NAVIGATIONS
}
