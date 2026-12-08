import { mkdtempSync, lstatSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claim, refuseBusy } from '../startup-1367-diag/host.ts'
import { arms, source } from './plan.ts'
import { runRounds } from './rounds.ts'
import { docker } from './stack.ts'
import { checkInterruptedCleanup } from './interruption.ts'

if (process.platform !== 'darwin') throw new Error('Functional smoke requires macOS')
const busy = '/Users/tomoya/dev/fukulow/runs/HOST-BUSY'
refuseBusy(busy)
const output = mkdtempSync(join(tmpdir(), 'fp1487-smoke-'))
const ownership = claim(output, busy)
const stop = new AbortController()
const projects = new Set<string>()
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => stop.abort())

try {
  if (docker(['ps', '-q'])) throw new Error('Foreign container running')
  const images = Object.fromEntries(arms.map(arm => [arm,
    docker(['image', 'inspect', '--format', '{{.Id}}', `fukulow-1487-smoke:${source[arm]}`])])) as Record<typeof arms[number], string>
  console.log('MAC FUNCTIONAL SMOKE / NOT EVIDENCE')
  if (process.argv.length === 3 && process.argv[2] === '--check-interruption') {
    await checkInterruptedCleanup(images.parent, output, projects, stop.signal)
    console.log('SIGTERM cleanup confirmed')
  } else {
    if (process.argv.length !== 2) throw new Error('Usage: smoke.ts [--check-interruption]')
    await runRounds({ mode: 'smoke', images, output, signal: stop.signal, projects,
      guard: ownership.assertOwned, stackRecord: () => {},
      save: ({ cell, arm, failure }) => { if (failure) console.log(JSON.stringify({ cell, arm, failure })) },
    })
  }
} finally {
  if (!projects.size && lstatSync(busy, { throwIfNoEntry: false })) {
    ownership.release()
    rmSync(output, { recursive: true })
  }
}
