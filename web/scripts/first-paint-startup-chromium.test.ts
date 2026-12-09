import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { type macProcesses } from '../../load/startup-1367-diag/mac-browser-processes.ts'
import { readBrowserReceipt } from '../../load/startup-1367-diag/ownership.ts'
import { startupChromium } from './first-paint-startup-chromium.ts'

let directory: string
function fixture(platform: NodeJS.Platform) {
  directory = mkdtempSync(join(tmpdir(), 'fp1367-chromium-'))
  const invalidate = vi.fn(async () => {})
  const host = { platform, executable: () => '/bin/echo', verifyChromiumAffinity: vi.fn(), macProcesses: vi.fn<typeof macProcesses>(() => []) }
  const guard = startupChromium(directory, { owner: 'test', directory }, invalidate, host)
  return { invalidate, host, guard, receipt: guard.options.env.FP1367_BROWSER_RECEIPT }
}
afterEach(() => rmSync(directory, { recursive: true, force: true }))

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
