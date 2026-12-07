import { afterEach, expect, it, vi } from 'vitest'
import { formatHostBusy } from '../../load/launcher/host-busy.ts'
import { cpus796, measurementSlice, sets796 } from '../../load/harness-core/frequency-layout.ts'
import { linuxPowerSettings } from '../../load/reactions-629/ubuntu-power.ts'
import { linuxForeignWorkers } from './first-paint-startup-linux-processes.ts'
import { startupClientPlacement } from './first-paint-startup-placement.ts'
import { matchesStartupHost, startupHostGuard } from './first-paint-startup-host.ts'

const { execFileSync, readFileSync } = vi.hoisted(() => ({ execFileSync: vi.fn(), readFileSync: vi.fn() }))
vi.mock('node:child_process', async original => ({ ...await original(), execFileSync }))
vi.mock('node:fs', async original => ({ ...await original(), readFileSync }))
vi.mock('./first-paint-startup-linux-processes.ts', () => ({ linuxForeignWorkers: vi.fn() }))
vi.mock('./first-paint-startup-placement.ts', () => ({ startupClientPlacement: vi.fn() }))
vi.mock('../../load/reactions-629/ubuntu-power.ts', async original => ({ ...await original(), linuxPowerSettings: vi.fn() }))

const power = { logicalCpus: cpus796.length, governors: { performance: cpus796 }, boost: '0',
  policyBoost: { 0: cpus796 }, ac: [{ supply: 'AC', online: true }] }
const linux = { platform: 'linux', placement: { slice: measurementSlice, client: sets796.client, server: sets796.server } } as const
const mac = { platform: 'darwin' } as const

function fixture(platform = 'linux') {
  const claim = formatHostBusy('queue', ['startup'], new Date(0), 'session')
  vi.stubGlobal('process', Object.create(process, { platform: { value: platform } }))
  vi.stubEnv('FUKULOW_HOST_BUSY', '/fake/HOST-BUSY')
  vi.stubEnv('FUKULOW_LAUNCH_JOB', 'startup')
  vi.stubEnv('FUKULOW_LAUNCH_SESSION', 'session')
  readFileSync.mockReturnValue(claim)
  execFileSync.mockImplementation((file: string, args: string[]) => {
    if (file !== 'docker' || args[0] !== 'ps') throw new Error('Unexpected host command')
    return ''
  })
  vi.mocked(linuxPowerSettings).mockReturnValue(power)
  vi.mocked(linuxForeignWorkers).mockReturnValue([])
}

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.resetAllMocks()
})

it('accepts only the corresponding rehearsal platform and placement, including legacy Mac rehearsals', () => {
  expect(matchesStartupHost(linux, linux)).toBe(true)
  expect(matchesStartupHost(undefined, mac)).toBe(true)
  expect(matchesStartupHost(mac, mac)).toBe(true)
  expect(matchesStartupHost(linux, mac)).toBe(false)
  expect(matchesStartupHost(mac, linux)).toBe(false)
  expect(matchesStartupHost(undefined, linux)).toBe(false)
  expect(matchesStartupHost({ ...linux, placement: { ...linux.placement, client: [0] } }, linux)).toBe(false)
})

it('refuses unsupported platforms and platform/guard mismatches', async () => {
  fixture('freebsd')
  await expect(startupHostGuard('linux')).rejects.toThrow(/macOS or Linux/)
  fixture('darwin')
  await expect(startupHostGuard('linux')).rejects.toThrow(/macOS requires a host guard path/)
  fixture()
  await expect(startupHostGuard('missing.ts')).rejects.toThrow(/Linux requires hostGuard/)
})

it('requires a readable claim for exactly this job and session, including during a cell', async () => {
  fixture()
  const guard = await startupHostGuard('linux')
  for (const [jobs, session] of [[['startup', 'other'], 'session'], [['other'], 'session'], [['startup'], 'elsewhere']] as const) {
    readFileSync.mockReturnValue(formatHostBusy('queue', jobs, new Date(0), session))
    await expect(startupHostGuard('linux')).rejects.toThrow(/Exclusive Linux launcher/)
    expect(guard.failures(true)).toContain('Linux launcher HOST-BUSY claim lost')
  }
  readFileSync.mockImplementation(() => { throw new Error('Unreadable') })
  await expect(startupHostGuard('linux')).rejects.toThrow(/Exclusive Linux launcher/)
})

it('checks each Ubuntu host condition and rejects foreign or unreadable processes and containers', async () => {
  fixture()
  const guard = await startupHostGuard('linux')
  expect(guard.host).toEqual(linux)
  expect(guard.failures()).toEqual([])
  expect(linuxForeignWorkers).toHaveBeenCalledWith(process.pid, true)
  vi.mocked(linuxForeignWorkers).mockReturnValueOnce(['vitest (pid 44)'])
  expect(guard.failures(true)).toEqual(['vitest (pid 44)'])
  vi.mocked(linuxForeignWorkers).mockImplementationOnce(() => { throw new Error('cmdline denied') })
  expect(guard.failures()).toEqual(['Host guard check failed: Error: cmdline denied'])
  vi.mocked(startupClientPlacement).mockImplementationOnce(() => { throw new Error('wrong CPU placement') })
  expect(guard.failures()).toEqual(['Host guard check failed: Error: wrong CPU placement'])
  vi.mocked(linuxPowerSettings).mockReturnValueOnce({ logicalCpus: 0, governors: null, ac: null, boost: null, policyBoost: { 0: [] } })
  expect(guard.failures()).toContain('CPU count differs from #796')
  vi.mocked(linuxPowerSettings).mockReturnValueOnce({ logicalCpus: power.logicalCpus, governors: null, ac: null, boost: null, policyBoost: null })
  expect(guard.failures()).toEqual([
    'CPU governor is not performance on every CPU: "unreadable"',
    'not on AC power', 'boost is unreadable, required 0', 'per-CPU boost is not 0 on every CPU: "unreadable"',
  ])
  const rows = ['aaaaaaaaaaaa fukulow-fp1367 db 1367', 'bbbbbbbbbbbb fukulow-fp1367-a migrate 1367',
    'cccccccccccc fukulow-fp1367-staged app 1367', 'dddddddddddd fukulow-fp1367-staged-next caddy 1367'].join('\n')
  execFileSync.mockReturnValue(rows)
  expect(guard.failures()).toEqual(['Foreign container running'])
  expect(guard.failures(true)).toEqual([])
  for (const row of ['eeeeeeeeeeee other app 1367', 'eeeeeeeeeeee fukulow-fp1367 nginx 1367', 'eeeeeeeeeeee fukulow-fp1367 db 123',
    'eeeeeeeeeeee fukulow-fp1367 db 1367 more', 'unreadable row']) {
    execFileSync.mockReturnValueOnce(`${rows}\n${row}`)
    expect(guard.failures(true)).toEqual(['Foreign container running'])
  }
  execFileSync.mockImplementationOnce(() => { throw new Error('docker ps denied') })
  expect(guard.failures(true)).toEqual(['Host guard check failed: Error: docker ps denied'])
})
