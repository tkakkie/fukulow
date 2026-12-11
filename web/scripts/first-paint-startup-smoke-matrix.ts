import { mkdirSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ownerFilter, startupOwnership } from '../../load/startup-1367-diag/ownership.ts'
import { startupHostGuard } from './first-paint-startup-host.ts'
import { startupCellRunner, startupProjects, type StartupImage } from './first-paint-startup-run-cell.ts'
import { recordStartupScope } from './first-paint-startup-scope-receipt.ts'
import type { StartupArm } from './first-paint-startup-plan.ts'
import type { StartupSmokeMode } from './first-paint-startup-smoke-mode.ts'

export async function runStartupSmokeMatrix(output: string, smoke: StartupSmokeMode,
  readConfig: () => { hostGuard: string; out: string; images: Record<StartupArm, StartupImage> },
  inspectImage: (pin: StartupImage) => { id: string }) {
  const ownership = startupOwnership()
  mkdirSync(output)
  const path = join(output, 'matrix.json')
  const cell = { arm: 'A′', condition: 'F0', path: '/', profile: 'unthrottled', fault: 'none', faultMode: 'first-only' } as const
  function record(outcome: 'RUNNING' | 'INVALID' | 'COMPLETE', failure?: string) {
    const scratch = `${path}.${process.pid}.tmp`
    writeFileSync(scratch, JSON.stringify({ mode: '--preflight-smoke', smoke, owner: ownership.owner, sampling: false, outcome, failure }))
    renameSync(scratch, path)
  }
  // The supervisor preserves these fields when it marks the interrupted smoke INVALID.
  record('RUNNING')
  try {
    const config = readConfig()
    if (process.platform !== 'linux' || config.hostGuard !== 'linux' || config.out !== output) {
      throw new Error('Startup smoke requires the supervised #796 Linux output')
    }
    const { failures } = await startupHostGuard(config.hostGuard, {
      projects: () => Object.values(startupProjects(ownership.owner)), workloadLabel: ownerFilter(ownership.owner),
    })
    const problems = failures()
    if (problems.length) throw new Error(problems.join('; '))
    recordStartupScope(output, ownership.owner)
    const id = inspectImage(config.images[cell.arm]).id
    const runner = startupCellRunner({ attemptRoot: output, mode: '--rehearsal', pins: config.images,
      images: { [cell.arm]: id }, inspectImage: pin => inspectImage(pin).id, ownership, hostFailures: failures })
    let guardError: string | undefined
    try { await runner.runSmoke(cell, smoke, reason => { guardError ??= reason }) }
    catch (error) { throw guardError ? new Error(guardError) : error }
    if (guardError) throw new Error(guardError)
    if (smoke !== 'normal') throw new Error(`Unexpected successful ${smoke} smoke`)
    record('COMPLETE')
  } catch (error) {
    record('INVALID', String(error))
    throw error
  }
}
