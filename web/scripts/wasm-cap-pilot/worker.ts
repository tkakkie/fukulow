import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { writeRecord, stamp } from './artifacts.ts'
import { WrongCpuMask, wrongMaskExit, recordProcess } from './placement.ts'
import { requireLauncher, verifyReceiveArtifacts, type Pins } from './pins.ts'
import { databaseWarmups, parentImage, parentImageId, parentSha, projectPrefix, type Unit } from './plan.ts'

export type Job = { unit: Unit; pins: Pins; out: string }
const root = fileURLToPath(new URL('../../..', import.meta.url))

async function paint(job: Job, unit: Extract<Unit, { kind: 'paint' }>) {
  for (const key of Object.keys(process.env)) {
    if (/^(FIRST_PAINT_|COMPOSE_|POSTGRES_)/.test(key) ||
        (key.startsWith('FUKULOW_') && key !== 'FUKULOW_HOST_BUSY' && !key.startsWith('FUKULOW_LAUNCH_'))) {
      delete process.env[key]
    }
  }
  Object.assign(process.env, {
    FIRST_PAINT_OUT: job.out, FIRST_PAINT_EXTERNAL: '0', FIRST_PAINT_DOMAIN: 'localhost',
    FIRST_PAINT_PROJECT: `${projectPrefix}-${unit.lane.toLowerCase()}`, FIRST_PAINT_IMAGE: parentImage,
    FIRST_PAINT_SOURCE_SHA: parentSha, FIRST_PAINT_IMAGE_DIGEST: parentImageId,
    FIRST_PAINT_SCENARIO: 'load', FIRST_PAINT_RUNS: String(unit.count), FIRST_PAINT_WARMUP: String(databaseWarmups),
  })
  const { runFirstPaintPilot } = await import('../first-paint.ts')
  await runFirstPaintPilot({ out: job.out, unit, browserSha256: job.pins.browserSha256 })
}

async function main(file: string) {
  requireLauncher(root)
  const job = JSON.parse(readFileSync(file, 'utf8')) as Job
  try {
    recordProcess(job.out, 'client', process.pid, 'worker')
    if (job.unit.kind === 'paint') await paint(job, job.unit)
    else {
      verifyReceiveArtifacts(root, job.pins)
      const { runReceive } = await import('./receive.ts')
      await runReceive(job.out, job.unit, job.pins)
    }
  } catch (error) {
    if (!(error instanceof WrongCpuMask)) throw error
    writeRecord(join(job.out, 'wrong-mask.json'), { ...stamp(), evidence: error.message })
    process.exitCode = wrongMaskExit
  }
}

if (import.meta.main) await main(process.argv[2])
