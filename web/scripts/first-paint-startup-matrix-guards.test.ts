import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { formatHostBusy } from '../../load/launcher/host-busy.ts'
import { runStartupMatrix } from './first-paint-startup-matrix.ts'
import { runStartupSchedule, STARTUP_BASELINE_SHA, startupCellId, startupCells } from './first-paint-startup-schedule.ts'

const { execFileSync, spawn, loadavg } = vi.hoisted(() => ({ execFileSync: vi.fn(), spawn: vi.fn(), loadavg: vi.fn() }))
vi.mock('node:child_process', async (original) => ({ ...await original(), execFileSync, spawn }))
vi.mock('node:os', async (original) => ({ ...await original(), loadavg }))
vi.mock('./first-paint-startup-schedule.ts', async (original) => ({ ...await original(), runStartupSchedule: vi.fn() }))
const schedule = vi.mocked(runStartupSchedule)

import { STARTUP_COMBINED_SHA } from './first-paint-startup-plan.ts'

const pins = {
  A: { image: 'combined', sha: STARTUP_COMBINED_SHA },
  'A′': { image: 'candidate', sha: 'a'.repeat(40) },
  B: { image: 'baseline', sha: STARTUP_BASELINE_SHA },
}
const imageIds = { A: `sha256:${'a'.repeat(64)}`, B: `sha256:${'b'.repeat(64)}`, 'A′': `sha256:${'d'.repeat(64)}` }
let directory: string

function fixture(images = imageIds, listContainers = () => '') {
  directory = mkdtempSync(join(tmpdir(), 'first-paint-matrix-'))
  const config = join(directory, 'config.json')
  const out = join(directory, 'output')
  const hostGuard = join(directory, 'host-guard.mjs')
  const busy = join(directory, 'HOST-BUSY')
  writeFileSync(config, JSON.stringify({ out, seed: 1173, hostGuard, images: pins }))
  writeFileSync(join(directory, 'matrix.json'), JSON.stringify({ outcome: 'COMPLETE', startupFaultRevision: 5, images, pins }))
  writeFileSync(hostGuard, 'export const findForeign = () => []\n')
  writeFileSync(busy, formatHostBusy('test', ['startup'], new Date(0), 'test-session'))
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'darwin' } }))
  vi.stubEnv('FUKULOW_HOST_BUSY', busy)
  vi.stubEnv('FUKULOW_LAUNCH_JOB', 'startup')
  vi.stubEnv('FUKULOW_LAUNCH_SESSION', 'test-session')
  execFileSync.mockImplementation((file: string, args: string[]) => {
    if (args[0]?.endsWith('first-paint-startup-gate.ts') || file === 'ps') return ''
    if (file === 'pmset') return "'AC Power'"
    if (file === 'docker' && args[0] === 'ps') return listContainers()
    if (file === 'docker' && args[0] === 'image') {
      const arm = args.at(-1) === pins.A.image ? 'A' : args.at(-1) === pins.B.image ? 'B' : 'A′'
      return `${imageIds[arm]} ${pins[arm].sha}`
    }
    throw new Error(`Unexpected command ${file} ${args.join(' ')}`)
  })
  return { args: [config, '--formal', directory], out }
}

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.resetAllMocks()
  rmSync(directory, { recursive: true, force: true })
})

it.each(['A', 'A′', 'B'] as const)('refuses a rebuilt arm %s before formal scheduling despite matching source pins', async (arm) => {
  const { args, out } = fixture({ ...imageIds, [arm]: `sha256:${'c'.repeat(64)}` })
  schedule.mockRejectedValue(new Error('Formal scheduling started'))
  await expect(runStartupMatrix(args)).rejects.toThrow(`Rehearsal image ID differs for arm ${arm}`)
  expect(schedule).not.toHaveBeenCalled()
  expect(JSON.parse(readFileSync(join(out, 'matrix.json'), 'utf8'))).toMatchObject({ outcome: 'INVALID', startupFaultRevision: 5 })
})

it('records the highest in-cell load without failing and still rejects foreign projects', async () => {
  const own = 'id fukulow-fp1367 migrate'
  let containers = own
  const { args } = fixture(imageIds, () => containers)
  vi.useFakeTimers()
  spawn.mockImplementation(() => {
    const child = new EventEmitter()
    setTimeout(() => child.emit('exit', 1), 10_001)
    return child
  })
  schedule.mockImplementation(async ({ guard, runCell }) => {
    expect(guard()).toEqual(['Foreign container running'])
    const poll = async (round: number) => {
      loadavg.mockReturnValueOnce([2, 0, 0]).mockReturnValueOnce([8, 0, 0]).mockReturnValueOnce([5, 0, 0])
      const failures: string[] = []
      const cell = runCell(startupCells[0], round, failures)
      await vi.advanceTimersByTimeAsync(10_001)
      expect(await cell).toMatchObject({ inCellLoad1Max: 8 })
      return failures
    }
    expect(await poll(1)).toEqual([])
    containers = `${own}\nother-id another-project migrate`
    expect(await poll(2)).toEqual(['Foreign container running'])
    return Object.fromEntries(startupCells.map((cell) => [startupCellId(cell), { runs: [], reports: [], failures: [] }]))
  })
  await runStartupMatrix(args)
  expect(schedule).toHaveBeenCalledOnce()
})
