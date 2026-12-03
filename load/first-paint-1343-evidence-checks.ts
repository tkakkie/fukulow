import { phases, type Phase } from './first-paint-1343-cells.ts'
import { capturedEvidence, type Check } from './first-paint-1343-load.ts'
import { observeRequests, requestCriteria, type Observation } from './first-paint-1343-request-checks.ts'
import type { Result1343 } from './first-paint-1343-results.ts'

export function check1343RequestCapture(results: readonly Result1343[], phase: Phase) {
  const observations = new Map(requestCriteria.map(id => [id, {
    missing: [] as string[], violating: [] as string[],
  }]))
  for (const { invocation, samples } of results) {
    const { cell, arm, directory } = invocation
    // The before arm is unmodified main without capture hooks; a candidate with zero requests of each kind adds none.
    if (arm === 'before') continue
    const observed = Array.from({ length: phases[phase].runs }, (_, index) =>
      observeRequests(samples?.length === phases[phase].runs ? capturedEvidence(samples[index]) : undefined, cell, arm))
    for (const id of requestCriteria) {
      if (id === 'zero-queued-work-after-cancel' && !cell.cancel) continue
      const report = observations.get(id)!
      observed.forEach((run, index) => {
        const row: Observation | undefined = run[id]
        const label = `${directory} run ${index + 1}`
        if (!row?.complete) report.missing.push(label)
        if (row?.violated) report.violating.push(label)
      })
    }
  }
  return observations
}

export function check1343Requests(results: readonly Result1343[]): Check[] {
  return Array.from(check1343RequestCapture(results, 'formal'), ([id, { missing, violating }]) => ({
    id,
    status: violating.length ? 'FAIL' : missing.length ? 'UNVERIFIABLE' : 'PASS',
    detail: [
      violating.length && `Violations (${violating.length}): ${violating.slice(0, 5).join(', ')}.`,
      missing.length && `Incomplete capture (${missing.length}): ${missing.slice(0, 5).join(', ')}.`,
    ].filter(Boolean).join(' ') || 'Complete capture for every applicable run, with zero violations.',
  }))
}
