import { accessSync, constants, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { chromium } from '@playwright/test'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { linuxAffinityReaders, monitorChromiumAffinity, verifyChromiumAffinity } from '../../load/startup-1367-diag/browser-affinity.ts'
import { browserMarker, type StartupOwnership } from '../../load/startup-1367-diag/ownership.ts'

function headlessShell() {
  const require = createRequire(import.meta.url)
  const core = dirname(require.resolve('playwright-core/package.json'))
  const manifest = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8')) as {
    browsers: { name: string; revision: string }[]
  }
  const shell = manifest.browsers.find(({ name }) => name === 'chromium-headless-shell')
  if (!shell || !/^\d+$/.test(shell.revision)) throw new Error('Missing Playwright headless shell revision')
  // Use the same browser store (including PLAYWRIGHT_BROWSERS_PATH) as the default launch.
  let installed = chromium.executablePath()
  while (!/^chromium-\d+$/.test(basename(installed))) {
    const parent = dirname(installed)
    if (parent === installed) throw new Error('Could not locate the Playwright browser store')
    installed = parent
  }
  const store = dirname(installed)
  const system = process.platform === 'linux' ? process.arch === 'x64' ? 'linux64' : 'linux-arm64' : `mac-${process.arch}`
  const path = join(store, `chromium_headless_shell-${shell.revision}`, `chrome-headless-shell-${system}`, 'chrome-headless-shell')
  accessSync(path, constants.X_OK)
  return path
}

export function startupChromium(output: string, ownership: StartupOwnership) {
  const wrapper = join(output, 'launch-chromium')
  const receipt = join(ownership.directory, `browser-${process.pid}`)
  const cpus = process.platform === 'linux' ? sets796.client : undefined
  writeFileSync(wrapper, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$$" > "${FP1367_BROWSER_RECEIPT}.tmp"',
    'mv "${FP1367_BROWSER_RECEIPT}.tmp" "$FP1367_BROWSER_RECEIPT"',
    'if [[ -n "$FP1367_BROWSER_CPUS" ]]; then',
    '  exec taskset -c "$FP1367_BROWSER_CPUS" "$FP1367_BROWSER_EXE" "$@"',
    'fi',
    'exec "$FP1367_BROWSER_EXE" "$@"',
    '',
  ].join('\n'), { mode: 0o700, flag: 'wx' })
  function browserPid() {
    const pid = Number(readFileSync(receipt, 'utf8').trim())
    if (!Number.isSafeInteger(pid) || pid <= 1) throw new Error('Missing Chromium PID after launch')
    return pid
  }
  return {
    marker: browserMarker(ownership.owner),
    options: {
      executablePath: wrapper, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      env: { ...process.env, FP1367_BROWSER_RECEIPT: receipt, FP1367_BROWSER_CPUS: cpus ? cpuList(cpus) : '',
        FP1367_BROWSER_EXE: headlessShell() },
    },
    monitor(invalidate: (error: unknown) => void) {
      const pid = browserPid()
      return cpus ? monitorChromiumAffinity(() => verifyChromiumAffinity(pid, cpus), invalidate) : undefined
    },
    forgetClosedGroup() {
      const pid = browserPid()
      if (!linuxAffinityReaders.processes().some(row => row.group === pid)) rmSync(receipt)
    },
  }
}
