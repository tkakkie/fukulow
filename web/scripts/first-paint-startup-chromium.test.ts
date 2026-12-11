import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { type macProcesses } from '../../load/startup-1367-diag/mac-browser-processes.ts'
import { verifyChromiumAffinity } from '../../load/startup-1367-diag/browser-affinity.ts'
import { affinityReceiptFile } from './first-paint-startup-affinity-receipt.ts'
import { readBrowserReceipt } from '../../load/startup-1367-diag/ownership.ts'
import { startupChromium } from './first-paint-startup-chromium.ts'

let directory: string
function fixture(platform: NodeJS.Platform) {
  directory = mkdtempSync(join(tmpdir(), 'fp1367-chromium-'))
  const invalidate = vi.fn(async () => {})
  const host = { platform, executable: () => '/bin/echo', verifyChromiumAffinity: vi.fn(verifyChromiumAffinity),
    macProcesses: vi.fn<typeof macProcesses>(() => []), listAffinity: () => ['42'],
    readAffinity: (path: string) => path.endsWith('/cgroup.procs') ? '42\n'
      : path.endsWith('/status') ? 'Cpus_allowed_list: 1,3,5,9,11,13\n' : '1,3,5,9,11,13\n',
  }
  const guard = startupChromium(directory, { owner: 'test', directory }, invalidate, host)
  return { invalidate, host, guard, receipt: guard.options.env.FP1367_BROWSER_RECEIPT }
}
afterEach(() => rmSync(directory, { recursive: true, force: true }))

it('keeps the host placement settings when the caller overrides only the browser executable', () => {
  directory = mkdtempSync(join(tmpdir(), 'fp1367-chromium-'))
  const guard = startupChromium(directory, { owner: 'test', directory }, async () => {}, { executable: () => '/bin/echo' })
  expect(guard.options.env.FP1367_BROWSER_EXE).toBe('/bin/echo')
  expect(guard.options.env.FP1367_BROWSER_PLATFORM).toBe(process.platform)
  expect(guard.options.env.FP1367_BROWSER_CPUS).toBe(process.platform === 'linux' ? '1,3,5,9,11,13' : '')
})

it('execs taskset with the client CPU list ahead of Chromium and preserves its arguments', () => {
  const { guard, receipt } = fixture('linux')
  writeFileSync(join(directory, 'taskset'), '#!/bin/bash\nprintf "%s\\n" "$@"\n', { mode: 0o700 })
  const result = spawnSync(guard.options.executablePath, [guard.marker, '--test=value with spaces'], {
    encoding: 'utf8', env: { ...guard.options.env, PATH: `${directory}:${process.env.PATH}` },
  })
  expect(result.status, result.stderr).toBe(0)
  expect(result.stdout.trimEnd().split('\n')).toEqual([
    '-c', '1,3,5,9,11,13', '/bin/echo', '--fukulow-startup-owner=test', '--test=value with spaces',
  ])
  expect(readBrowserReceipt(receipt).pid).toBe(result.pid)
  expect(guard.options).toMatchObject({ handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
})

it('invalidates on a helper mismatch immediately before browser close even in a short cell', async () => {
  const { guard, host, invalidate, receipt } = fixture('linux')
  writeFileSync(receipt, '42\n')
  await guard.verifyAffinity?.()
  const mismatch = new Error('late utility process affinity mismatch')
  host.verifyChromiumAffinity.mockImplementationOnce(() => { throw mismatch })
  const close = vi.fn(async () => {
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(mismatch)
  })
  await expect(guard.close({ close })).rejects.toThrow(mismatch)
  expect(host.verifyChromiumAffinity).toHaveBeenCalledTimes(2)
  expect(close).toHaveBeenCalledOnce()
  expect(existsSync(receipt)).toBe(false)
})

it('waits for a closing Mac helper and retires the receipt before PGID reuse', async () => {
  const { guard, host, receipt } = fixture('darwin')
  const started = 'Wed Dec  9 15:14:21 2026'
  writeFileSync(receipt, `42\n${started}\n/path/chrome-headless-shell\n`)
  const helper = { pid: 43, group: 42, started, args: '/path/chrome-headless-shell --type=renderer' }
  const reused = { pid: 42, group: 42, started: 'Wed Dec  9 16:14:21 2026', args: '/foreign/process' }
  host.macProcesses.mockReturnValueOnce([helper]).mockReturnValueOnce([reused])
  const close = vi.fn(async () => {})
  await guard.close({ close })
  expect(close).toHaveBeenCalledOnce()
  expect(host.macProcesses).toHaveBeenCalledTimes(2)
  expect(existsSync(receipt)).toBe(false)
  expect(guard.verifyAffinity).toBeUndefined()
})

it('persists the launch and close checks before closing the browser', async () => {
  const { guard, receipt } = fixture('linux')
  const evidence = join(directory, affinityReceiptFile)
  writeFileSync(receipt, '42\n')
  await guard.verifyAffinity?.()
  await guard.verifyAffinity?.('page-setup', 1)
  await guard.verifyAffinity?.('after-capture', 1)
  await guard.close({ close: async () => {
    const checks = readFileSync(evidence, 'utf8').trimEnd().split('\n').map(line => JSON.parse(line))
    expect(checks.map(({ boundary, run }) => [boundary, run])).toEqual([
      ['after-launch', undefined], ['page-setup', 1], ['after-capture', 1], ['before-close', undefined],
    ])
    expect(checks.every(row => row.leader === 42 && row.processCount === 1 && row.threadCount === 1)).toBe(true)
  } })
  expect(existsSync(evidence)).toBe(true)
  expect(existsSync(receipt)).toBe(false)
})
