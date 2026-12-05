import { read1343Results, unexpectedReports } from './first-paint-1343-results.ts'
import { check1343Host } from './first-paint-1343-host-check.ts'
import { check1343RequestCapture } from './first-paint-1343-evidence-checks.ts'

export function check1343Rehearsal(directory: string): string[] {
  const results = read1343Results(directory, 'rehearsal')
  const host = check1343Host(results)
  const capture = check1343RequestCapture(results, 'rehearsal')
  return [
    ...unexpectedReports(directory, 'rehearsal').map(name => `${name}: unexpected results.json`),
    ...results.flatMap(({ invocation, failures }) =>
      failures.map(failure => `${invocation.directory}: ${failure}`)),
    ...(host.status === 'UNVERIFIABLE' ? [`${host.id}: ${host.detail}`] : []),
    ...Array.from(capture).flatMap(([id, { missing }]) =>
      missing.length ? [`${id}: incomplete capture in ${missing.join(', ')}`] : []),
  ]
}

if (import.meta.main) {
  if (process.argv.length !== 3) {
    console.error('Usage: node load/first-paint-1343-rehearsal-gate.ts <rehearsal dir>')
    process.exitCode = 1
  } else {
    const failures = check1343Rehearsal(process.argv[2])
    if (failures.length) {
      for (const failure of failures) console.error(failure)
      process.exitCode = 1
    } else {
      console.log('#1343 rehearsal passed first-paint eligibility and evidence coverage checks')
    }
  }
}
