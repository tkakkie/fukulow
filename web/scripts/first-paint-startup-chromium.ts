import { accessSync, constants, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { chromium, type Browser } from '@playwright/test'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { verifyChromiumAffinity } from '../../load/startup-1367-diag/browser-affinity.ts'
import { macBrowserGroup, macProcesses } from '../../load/startup-1367-diag/mac-browser-processes.ts'
import { browserMarker, readBrowserReceipt, type StartupOwnership } from '../../load/startup-1367-diag/ownership.ts'

import { recordStartupAffinity, type VerifyStartupAffinity } from './first-paint-startup-affinity-receipt.ts'
import { startupSmokeWorker } from './first-paint-startup-smoke-mode.ts'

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

const browserHost = { platform: process.platform, executable: headlessShell, verifyChromiumAffinity, macProcesses }
type ChromiumHost = typeof browserHost & { readAffinity?: (path: string) => string; listAffinity?: (path: string) => string[] }

export function startupChromium(output: string, ownership: StartupOwnership, invalidate: (error: unknown) => Promise<void>,
  overrides: Partial<ChromiumHost> = {}) {
  const host = { ...browserHost, ...overrides }
  const wrapper = join(output, 'launch-chromium')
  const receipt = join(ownership.directory, `browser-${process.pid}`)
  const cpus = host.platform === 'linux' ? sets796.client : undefined
  const inject = startupSmokeWorker(process.env, host.platform) === 'guard'
  const marker = browserMarker(ownership.owner)
  writeFileSync(wrapper, [
    '#!/usr/bin/env bash',
    'set -euo pipefail',
    'printf "%s\\n" "$$" > "${FP1367_BROWSER_RECEIPT}.tmp"',
    'if [[ "$FP1367_BROWSER_PLATFORM" == darwin ]]; then',
    '  LC_ALL=C TZ=UTC /bin/ps -p "$$" -o lstart= >> "${FP1367_BROWSER_RECEIPT}.tmp"',
    '  printf "%s\\n" "$FP1367_BROWSER_EXE" >> "${FP1367_BROWSER_RECEIPT}.tmp"',
    'fi',
    'mv "${FP1367_BROWSER_RECEIPT}.tmp" "$FP1367_BROWSER_RECEIPT"',
    'if [[ -n "$FP1367_BROWSER_CPUS" ]]; then',
    '  exec taskset -c "$FP1367_BROWSER_CPUS" "$FP1367_BROWSER_EXE" "$@"',
    'fi',
    'exec "$FP1367_BROWSER_EXE" "$@"',
    '',
  ].join('\n'), { mode: 0o700, flag: 'wx' })
  async function invalid(error: unknown): Promise<never> {
    await invalidate(error)
    throw error
  }
  let failed: Promise<never> | undefined
  let launched = false
  const verifyAffinity: VerifyStartupAffinity | undefined = cpus ? async (boundary, run) => {
    if (failed) return failed
    try {
      const leader = readBrowserReceipt(receipt).pid
      // first-paint.ts calls the guard after launch and during unscored warm-up/cache priming.
      const phase = boundary ?? (launched ? undefined : 'after-launch')
      if (phase) {
        recordStartupAffinity(output, phase, run, leader, ownership.owner, cpus, inject, host.verifyChromiumAffinity,
          host.readAffinity, host.listAffinity)
      } else host.verifyChromiumAffinity(leader, ownership.owner, cpus)
      launched = true
    } catch (error) { failed = invalid(error); return failed }
  } : undefined

  async function forgetClosedGroup() {
    if (host.platform === 'darwin') {
      const identity = readBrowserReceipt(receipt)
      for (let poll = 0; macBrowserGroup(host.macProcesses(), identity, marker).length; poll++) {
        // A later cell may reuse the PGID after the last helper exits.
        if (poll === 20) throw new Error(`Chromium group ${identity.pid} survived browser.close()`)
        await delay(50)
      }
    }
    rmSync(receipt)
  }

  return {
    marker,
    options: {
      executablePath: wrapper, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false,
      env: { ...process.env, FP1367_BROWSER_RECEIPT: receipt, FP1367_BROWSER_CPUS: cpus ? cpuList(cpus) : '',
        FP1367_BROWSER_EXE: host.executable(), FP1367_BROWSER_PLATFORM: host.platform },
    },
    verifyAffinity,
    async close(browser: Pick<Browser, 'close'>) {
      try { await verifyAffinity?.('before-close') }
      finally {
        try {
          await browser.close()
          await forgetClosedGroup()
        } catch (error) { await invalid(error) }
      }
    },
  }
}
