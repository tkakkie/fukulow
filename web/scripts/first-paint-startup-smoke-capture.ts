import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import type { StartupSmokeMode } from './first-paint-startup-smoke-mode.ts'
import type { prepareStartupFaultCells } from './first-paint-startup-cells.ts'

export const startupSmokeCaptureFile = 'smoke-capture.json'

export async function runStartupSmokeCapture(mode: StartupSmokeMode, output: string,
  cells: Awaited<ReturnType<typeof prepareStartupFaultCells>>['cells']) {
  if (mode === 'guard') throw new Error('Injected Chromium guard did not stop before capture')
  if (cells.length !== 1) throw new Error('Expected exactly one unscored smoke cell')
  const evidence = await cells[0].smoke()
  if (!evidence.reachedTimeline || evidence.fcpMs === null || evidence.documentStatus !== 200) {
    throw new Error('The unscored capture did not reach first paint and Timeline')
  }
  const path = join(output, startupSmokeCaptureFile)
  writeFileSync(`${path}.tmp`, JSON.stringify({ sampling: false, worker: process.pid,
    documentStatus: evidence.documentStatus, reachedTimeline: evidence.reachedTimeline }))
  renameSync(`${path}.tmp`, path)
  if (mode === 'hold') {
    // Keep a live stack and browser for the launcher/supervisor signal checks.
    await sleep(120_000)
    throw new Error('Smoke signal was not received')
  }
}
