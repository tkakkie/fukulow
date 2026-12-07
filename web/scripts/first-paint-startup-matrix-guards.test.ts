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

import { STARTUP_COMBINED_SHA, STARTUP_PINS, STARTUP_PROJECTS, startupGroup } from './first-paint-startup-plan.ts'

const pins = {
  A: { image: 'combined', sha: STARTUP_COMBINED_SHA },
  'A′': { image: 'candidate', sha: STARTUP_PINS['A′'] },
  'A″': { image: 'next', sha: STARTUP_PINS['A″'] },
  B: { image: 'baseline', sha: STARTUP_BASELINE_SHA },
}
const imageIds = { A: `sha256:${'a'.repeat(64)}`, B: `sha256:${'b'.repeat(64)}`, 'A′': `sha256:${'d'.repeat(64)}`, 'A″': `sha256:${'e'.repeat(64)}` }
let directory: string

function fixture(images = imageIds, listContainers = () => '') {
  directory = mkdtempSync(join(tmpdir(), 'first-paint-matrix-'))
  const config = join(directory, 'config.json')
  const out = join(directory, 'output')
  const hostGuard = join(directory, 'host-guard.mjs')
  const busy = join(directory, 'HOST-BUSY')
  writeFileSync(config, JSON.stringify({ out, seed: 1173, hostGuard, images: pins, tFaultModes: ['first-only', 'all-matching-T'] }))
  writeFileSync(join(directory, 'matrix.json'), JSON.stringify({ outcome: 'COMPLETE', startupFaultRevision: 6, images, pins, tFaultModes: ['first-only', 'all-matching-T'] }))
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
      const arm = args.at(-1) === pins.A.image ? 'A' : args.at(-1) === pins.B.image ? 'B' : args.at(-1) === pins['A′'].image ? 'A′' : 'A″'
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

it.each(['A', 'A′', 'A″', 'B'] as const)('refuses a rebuilt arm %s before formal scheduling despite matching source pins', async (arm) => {
  const { args, out } = fixture({ ...imageIds, [arm]: `sha256:${'c'.repeat(64)}` })
  schedule.mockRejectedValue(new Error('Formal scheduling started'))
  await expect(runStartupMatrix(args)).rejects.toThrow(`Rehearsal image ID differs for arm ${arm}`)
  expect(schedule).not.toHaveBeenCalled()
  expect(JSON.parse(readFileSync(join(out, 'matrix.json'), 'utf8'))).toMatchObject({ outcome: 'INVALID', startupFaultRevision: 6, host: { platform: 'darwin' } })
})

it('records the highest in-cell load without failing and still rejects foreign projects', async () => {
  const own = ['id fukulow-fp1367 migrate 1367', 'id2 fukulow-fp1367-a app 1367',
    'id3 fukulow-fp1367-staged db 1367', 'id4 fukulow-fp1367-staged-next caddy 1367'].join('\n')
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

it('checks a plan offline and rejects wrong or missing pins and modes before touching the host', async () => {
  const { args } = fixture()
  const path = args[0]
  const config = JSON.parse(readFileSync(path, 'utf8'))
  const log = vi.spyOn(console, 'log').mockImplementation(() => {})
  try {
    await runStartupMatrix([path, '--check'])
    expect(log.mock.calls.flat().join(' ')).toMatch(/104 cells.*~3 h 36 min.*120 cells.*~4 h 09 min/)
    for (const images of [{ ...pins, 'A″': undefined }, { ...pins, 'A″': pins['A′'] }]) {
      writeFileSync(path, JSON.stringify({ ...config, images }))
      await expect(runStartupMatrix([path, '--check'])).rejects.toThrow('Unexpected source pins')
    }
    writeFileSync(path, JSON.stringify({ ...config, tFaultModes: ['all-matching-T'] }))
    await expect(runStartupMatrix([path, '--check'])).rejects.toThrow('Invalid tFaultModes')
    expect(execFileSync).not.toHaveBeenCalled()
  } finally {
    log.mockRestore()
  }
})

it('rejects a wrong image revision label before formal scheduling', async () => {
  const { args } = fixture()
  const inspect = execFileSync.getMockImplementation()!
  execFileSync.mockImplementation((file: string, args: string[]) =>
    file === 'docker' && args.at(-1) === pins['A″'].image ? `${imageIds['A″']} ${pins['A′'].sha}` : inspect(file, args))
  await expect(runStartupMatrix(args)).rejects.toThrow('Unexpected image revision')
  expect(schedule).not.toHaveBeenCalled()
})

it('closes all Compose workers when A″ exits before an F0 triplet is ready', async () => {
  const { args } = fixture()
  loadavg.mockReturnValue([2, 0, 0])
  const launched: string[] = []
  const stopped: string[] = []
  spawn.mockImplementation((_cmd, _args, options) => {
    const project = options.env.FIRST_PAINT_PROJECT as string
    launched.push(project)
    const child = Object.assign(new EventEmitter(), {
      connected: true,
      send(message: { kind: string }) {
        expect(message.kind).toBe('stop')
        stopped.push(project)
        child.connected = false
        queueMicrotask(() => child.emit('exit', 0))
      },
    })
    queueMicrotask(() => {
      if (project === STARTUP_PROJECTS['A″']) {
        child.connected = false
        child.emit('exit', 1)
      } else child.emit('message', { kind: 'ready' })
    })
    return child
  })
  schedule.mockImplementation(async ({ runGroup }) => {
    const lead = startupCells.find(({ arm, condition }) => arm === 'A′' && condition === 'F0')!
    const result = await runGroup(startupGroup(lead, 1), 1, [])
    expect(Object.values(result.members).every(({ runs, failure }) =>
      !runs.length && failure?.includes('Startup worker exited 1'))).toBe(true)
    return Object.fromEntries(startupCells.map((cell) => [startupCellId(cell), { runs: [], reports: [], failures: [] }]))
  })
  await runStartupMatrix(args)
  expect(launched).toEqual([STARTUP_PROJECTS.A, STARTUP_PROJECTS['A′'], STARTUP_PROJECTS['A″']])
  expect(stopped).toEqual([STARTUP_PROJECTS.A, STARTUP_PROJECTS['A′']])
})

it('refuses an Ubuntu rehearsal before a Mac formal run even if all image IDs match', async () => {
  const { args } = fixture()
  const manifest = join(directory, 'matrix.json')
  const previous = JSON.parse(readFileSync(manifest, 'utf8'))
  writeFileSync(manifest, JSON.stringify({ ...previous, host: { platform: 'linux' } }))
  await expect(runStartupMatrix(args)).rejects.toThrow('Rehearsal host platform or CPU placement differs')
  expect(schedule).not.toHaveBeenCalled()
  expect(execFileSync.mock.calls.some(([, command]) => command[0]?.endsWith('first-paint-startup-gate.ts'))).toBe(false)
})
