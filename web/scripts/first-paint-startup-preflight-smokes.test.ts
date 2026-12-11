import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { runStartupPreflightSmokes } from './first-paint-startup-preflight-smokes.ts'
import { launchStartupPreflightJob } from './first-paint-startup-preflight-launch.ts'
import { checkStartupGuardSmoke, startupSmokeEvidence } from './first-paint-startup-preflight-evidence.ts'
import { readStartupTeardown, recoverStartupSmokeClaim, releaseStartupSmokeClaim, signalStartupSupervisor,
  startupCleanupEvidence, startupJson, startupKillSurvivors, startupLauncherTeardown, startupOwnedResources, startupSignalTargets,
} from './first-paint-startup-preflight-teardown.ts'
import { formatHostBusy } from '../../load/launcher/host-busy.ts'
import type { Queue } from '../../load/launcher/queue.ts'

vi.mock('./first-paint-startup-preflight-launch.ts', async original => ({
  ...await original(), launchStartupPreflightJob: vi.fn(),
}))
vi.mock('./first-paint-startup-preflight-evidence.ts', async original => ({
  ...await original(), checkStartupGuardSmoke: vi.fn(), startupSmokeEvidence: vi.fn(),
}))
vi.mock('./first-paint-startup-preflight-teardown.ts', () => ({
  readStartupTeardown: vi.fn(), recoverStartupSmokeClaim: vi.fn(), releaseStartupSmokeClaim: vi.fn(), signalStartupSupervisor: vi.fn(),
  startupCleanupEvidence: vi.fn(), startupJson: vi.fn(), startupLauncherTeardown: vi.fn(), startupOwnedResources: vi.fn(),
  startupKillSurvivors: vi.fn(), startupSignalTargets: vi.fn(),
}))

const owners = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc', 'dddddddd'].map(prefix => `${prefix}-aaaa-aaaa-aaaa-aaaaaaaaaaaa`)
const claim = (owner: string) => formatHostBusy('diagnostic', ['matrix'], new Date(0), owner)
const cleanup = { scope: '/test', scopePids: [], containers: [], networks: [], volumes: [], empty: true }
let root: string
function fixture() {
  root = mkdtempSync(join(tmpdir(), 'fp1367-smokes-'))
  const hostBusy = join(root, 'HOST-BUSY')
  const queue = { name: 'diagnostic', chainDir: join(root, 'chain'), hostBusy,
    jobs: [{ name: 'matrix', issue: 1367, command: ['score'], out: join(root, 'scored') }],
  } as Queue
  const events: string[] = []
  const termo = vi.fn(() => { events.push('SIGTERM'); return true })
  vi.mocked(launchStartupPreflightJob).mockImplementation((path, log) => {
    const stage = path.split('/').at(-2)
    events.push(log.endsWith('refusal.log') ? 'refusal' : stage!)
    if (log.endsWith('refusal.log')) writeFileSync(log, 'HOST-BUSY held; refusing the startup matrix')
    else if (stage === 'term' || stage === 'kill') writeFileSync(hostBusy, claim(owners[stage === 'term' ? 2 : 3]))
    return { pid: 100, done: Promise.resolve(stage === 'normal' ? 0 : 3),
      terminate: termo, waitFor: async () => { events.push('ready') } }
  })
  vi.mocked(startupOwnedResources).mockReturnValue({ containers: ['container'], networks: ['network'], volumes: ['volume'] })
  vi.mocked(startupCleanupEvidence).mockReturnValue(cleanup)
  vi.mocked(startupJson).mockImplementation(path => path.includes('/term/')
    ? { outcome: 'INVALID', owner: owners[2], failure: 'SIGTERM' } : { outcome: 'COMPLETE', owner: owners[0] })
  vi.mocked(readStartupTeardown).mockImplementation(dir => {
    const stage = dir.split('/').at(-2)
    return { owner: owners[['normal', 'guard', 'term', 'kill'].indexOf(stage!)],
      confirmed: stage !== 'kill', reason: stage === 'kill' ? 'matrix group 101 started; teardown is pending' : 'confirmed' }
  })
  vi.mocked(startupLauncherTeardown).mockImplementation((_chain, _job, status, confirmed) =>
    ({ ...status, hostBusy: confirmed ? 'released' : 'kept', launcherReason: '' }))
  vi.mocked(startupSmokeEvidence).mockImplementation((_out, owner) => ({
    scope: { owner, pid: 101, scope: '/test', cgroup: '0::/test', effectiveCpus: '' },
    capture: { sampling: false, worker: 102, documentStatus: 200, reachedTimeline: true },
    affinity: [], clientPlacement: {}, serverPlacement: [],
  }))
  const supervisor = { pid: 104, parent: 100, start: 5000, group: 104, ticks: 0, command: 'node', state: 'S' }
  const matrixProcess = { ...supervisor, pid: 101, parent: 104, group: 101 }
  vi.mocked(startupSignalTargets).mockReturnValue({ supervisor, matrixProcess, groups: [104, 101] })
  vi.mocked(signalStartupSupervisor).mockImplementation(() => { events.push('SIGKILL') })
  vi.mocked(startupKillSurvivors).mockImplementation(() => {
    events.push('verify survivors')
    return { scopePids: [101, 102], matrixPid: 101 }
  })
  vi.mocked(recoverStartupSmokeClaim).mockImplementation(async () => {
    events.push('verify cleanup')
    return { ...cleanup, survivingGroups: [], problems: [], confirmed: true }
  })
  vi.mocked(releaseStartupSmokeClaim).mockImplementation(() => { events.push('release') })
  return { events, options: { queue, root, config: {}, env: {}, stop: new AbortController().signal,
    docker: () => '', record: vi.fn() } }
}

afterEach(() => {
  vi.resetAllMocks()
  rmSync(root, { recursive: true, force: true })
})

it('runs the four disposable launches in order and probes refusal before confirming the killed scope', async () => {
  const { events, options } = fixture()
  await runStartupPreflightSmokes(options)
  expect(events).toEqual(['normal', 'guard', 'term', 'ready', 'SIGTERM', 'kill', 'ready',
    'SIGKILL', 'verify survivors', 'refusal', 'verify cleanup', 'release'])
  expect(checkStartupGuardSmoke).toHaveBeenCalledExactlyOnceWith(join(root, 'guard', 'out'), owners[1])
  expect(startupSmokeEvidence).toHaveBeenCalledWith(join(root, 'normal', 'out'), owners[0], true)
  expect(startupOwnedResources).toHaveBeenCalledTimes(2)
  expect(startupCleanupEvidence).toHaveBeenCalledTimes(3)
  expect(vi.mocked(startupLauncherTeardown).mock.calls.map(call => call[3])).toEqual([true, true, true, false])
  expect(options.record).toHaveBeenCalledWith('kill', { survivors: { scopePids: [101, 102], matrixPid: 101 } })
  expect(releaseStartupSmokeClaim).toHaveBeenCalledExactlyOnceWith(options.queue.hostBusy, claim(owners[3]), owners[3], true)
})

it.each([
  ['an owner-less SIGTERM record', { outcome: 'INVALID', failure: 'SIGTERM' }],
  ['a SIGTERM record from a different owner', { outcome: 'INVALID', owner: owners[1], failure: 'SIGTERM' }],
  ['a matrix that stayed RUNNING', { outcome: 'RUNNING', owner: owners[2] }],
])('rejects %s after launcher SIGTERM', async (_name, matrix) => {
  const { events, options } = fixture()
  vi.mocked(startupJson).mockImplementation(path => path.includes('/term/') ? matrix : { outcome: 'COMPLETE', owner: owners[0] })
  await expect(runStartupPreflightSmokes(options)).rejects.toThrow('Launcher SIGTERM did not invalidate the disposable matrix')
  expect(events).toContain('SIGTERM')
  expect(events).not.toContain('kill')
})

it('fails closed when the killed supervisor leaves no live matrix or scope to test', async () => {
  const { events, options } = fixture()
  vi.mocked(startupKillSurvivors).mockReturnValue({ scopePids: [], matrixPid: null })
  await expect(runStartupPreflightSmokes(options)).rejects.toThrow('No live matrix or scoped processes')
  expect(events).not.toContain('refusal')
  expect(recoverStartupSmokeClaim).not.toHaveBeenCalled()
  expect(releaseStartupSmokeClaim).not.toHaveBeenCalled()
  expect(readFileSync(options.queue.hostBusy, 'utf8')).toBe(claim(owners[3]))
})

it('fails closed when the post-SIGKILL claim contains different bytes for the same owner', async () => {
  const { events, options } = fixture()
  const replacement = formatHostBusy('diagnostic', ['matrix'], new Date(1), owners[3])
  vi.mocked(signalStartupSupervisor).mockImplementation(() => writeFileSync(options.queue.hostBusy, replacement))
  await expect(runStartupPreflightSmokes(options)).rejects.toThrow('SIGKILL did not retain the exact smoke claim')
  expect(events).not.toContain('refusal')
  expect(recoverStartupSmokeClaim).not.toHaveBeenCalled()
  expect(releaseStartupSmokeClaim).not.toHaveBeenCalled()
  expect(readFileSync(options.queue.hostBusy, 'utf8')).toBe(replacement)
})

it('stops on unexpected guard behavior before launching either signal smoke', async () => {
  const { events, options } = fixture()
  vi.mocked(checkStartupGuardSmoke).mockImplementationOnce(() => { throw new Error('Guard did not stop before navigation') })
  await expect(runStartupPreflightSmokes(options)).rejects.toThrow('Guard did not stop before navigation')
  expect(events).not.toContain('term')
  expect(events).not.toContain('kill')
  expect(options.record).toHaveBeenLastCalledWith('guard', expect.objectContaining({ outcome: 'INVALID' }))
})
