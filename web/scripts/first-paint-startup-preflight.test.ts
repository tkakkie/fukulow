import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, expect, it, vi } from 'vitest'
import { STARTUP_ARMS, STARTUP_PINS } from './first-paint-startup-plan.ts'
import { runStartupPreflight } from './first-paint-startup-preflight.ts'
import { startupPreflightHost } from './first-paint-startup-preflight-host.ts'
import { launchStartupPreflightJob } from './first-paint-startup-preflight-launch.ts'
import { runStartupPreflightSmokes } from './first-paint-startup-preflight-smokes.ts'
import { readStartupTeardown, startupCleanupEvidence, startupLauncherTeardown } from './first-paint-startup-preflight-teardown.ts'

vi.mock('./first-paint-startup-preflight-host.ts', () => ({
  startupPreflightHost: vi.fn(), localStartupDocker: () => ({ DOCKER_HOST: 'unix:///mock.sock' }),
}))
vi.mock('./first-paint-startup-preflight-launch.ts', () => ({ launchStartupPreflightJob: vi.fn() }))
vi.mock('./first-paint-startup-preflight-smokes.ts', () => ({ runStartupPreflightSmokes: vi.fn() }))
vi.mock('./first-paint-startup-preflight-teardown.ts', async original => ({
  ...await original(), readStartupTeardown: vi.fn(), startupCleanupEvidence: vi.fn(), startupLauncherTeardown: vi.fn(),
}))

let root: string
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
function fixture() {
  vi.stubGlobal('process', Object.create(process, { platform: { value: 'linux' } }))
  root = mkdtempSync(join(tmpdir(), 'fp1367-preflight-gate-'))
  const chainDir = join(root, 'chain')
  const out = join(root, 'out')
  const config = join(root, 'config.json')
  const queue = join(root, 'queue.json')
  mkdirSync(chainDir)
  const references = { B: 'baseline', A: 'combined', 'A′': 'candidate', 'A″': 'next' }
  const images = Object.fromEntries(STARTUP_ARMS.map(arm => [arm, { image: references[arm], sha: STARTUP_PINS[arm] }]))
  writeFileSync(config, JSON.stringify({ out, seed: 2816065573, hostGuard: 'linux', images,
    tFaultModes: ['first-only', 'all-matching-T'] }))
  writeFileSync(queue, JSON.stringify({ name: 'diagnostic', chainDir, hostBusy: join(root, 'HOST-BUSY'),
    jobs: [{ name: 'matrix', issue: 1367, go: { quote: 'test', date: '2026-12-09' }, out,
      worktree: fileURLToPath(new URL('../..', import.meta.url)), commit: '12345678',
      command: ['node', 'web/scripts/first-paint-startup-matrix.ts', config, '--rehearsal'] }] }))
  const receipt = join(chainDir, 'startup-preflight', 'preflight.json')
  const placement = { owner: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', confirmed: true, reason: 'empty' }
  vi.mocked(startupPreflightHost).mockResolvedValue({ freeGiB: { output: 32, docker: 32 }, samples: [] })
  vi.mocked(readStartupTeardown).mockReturnValue(placement)
  vi.mocked(startupLauncherTeardown).mockReturnValue({ ...placement, hostBusy: 'released', launcherReason: '' })
  vi.mocked(startupCleanupEvidence).mockReturnValue({
    scope: '/test', scopePids: [], containers: [], networks: [], volumes: [], empty: true,
  })
  vi.mocked(launchStartupPreflightJob).mockImplementation(path => {
    expect(json(receipt).outcome).toBe('PASS')
    const job = json(path).jobs[0]
    expect(job.command.at(-1)).toBe('--rehearsal')
    expect(json(job.command[2])).toEqual(json(config))
    mkdirSync(out)
    writeFileSync(join(out, 'matrix.json'), '{"outcome":"COMPLETE"}')
    return { pid: 100, done: Promise.resolve(0), terminate: () => true, waitFor: async () => {} }
  })
  return { queue, receipt, out }
}
afterEach(() => {
  vi.resetAllMocks()
  vi.unstubAllGlobals()
  rmSync(root, { recursive: true, force: true })
})

it('accepts image references in the same-attempt preflight before launching the scored job', async () => {
  const { queue, receipt } = fixture()
  vi.mocked(runStartupPreflightSmokes).mockImplementation(async options => {
    expect(launchStartupPreflightJob).not.toHaveBeenCalled()
    options.record('normal', { outcome: 'PASS' })
  })
  await runStartupPreflight(queue, 'test', false)
  expect(launchStartupPreflightJob).toHaveBeenCalledOnce()
  expect(startupCleanupEvidence).toHaveBeenCalledOnce()
  expect(json(receipt)).toMatchObject({ outcome: 'PASS', checks: { normal: { outcome: 'PASS' }, scoredTeardown: { exit: 0 } } })
})

it('records the reason and leaves early evidence on preflight failure with no scored launch', async () => {
  const { queue, receipt, out } = fixture()
  vi.mocked(runStartupPreflightSmokes).mockImplementation(async options => {
    options.record('normal', { outcome: 'PASS' })
    throw new Error('scope evidence did not match')
  })
  await expect(runStartupPreflight(queue, 'test', false)).rejects.toThrow('scope evidence did not match')
  expect(launchStartupPreflightJob).not.toHaveBeenCalled()
  expect(json(receipt)).toMatchObject({ outcome: 'INVALID', checks: { normal: { outcome: 'PASS' } } })
  expect(json(join(out, 'matrix.json'))).toMatchObject({ outcome: 'INVALID', sampling: false, preflight: receipt,
    failure: expect.stringContaining('scope evidence did not match') })
})
