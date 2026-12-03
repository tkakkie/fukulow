import { read1343Results, unexpectedReports } from './first-paint-1343-results.ts'

export function check1343Rehearsal(directory: string): string[] {
  return [
    ...unexpectedReports(directory, 'rehearsal').map(name => `${name}: unexpected results.json`),
    ...read1343Results(directory, 'rehearsal').flatMap(({ invocation, failures }) =>
      failures.map(failure => `${invocation.directory}: ${failure}`)),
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
      console.log('#1343 rehearsal passed current first-paint eligibility and rev-2 cancel capture checks')
    }
  }
}
