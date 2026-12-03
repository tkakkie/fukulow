import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { allowedCpus, cpuList } from '../../../load/harness-core/cpusets.ts'
import { sets796 } from '../../../load/harness-core/frequency-layout.ts'
import { parseHostBusy } from '../../../load/launcher/host-busy.ts'
import { imageId } from '../wasm-cap-arm-images.ts'
import { browserVersion, parentSha, parentImage, parentImageId, pilotNode } from './plan.ts'

export type Pins = {
  parentSource: string
  wasmSha256: string
  glueSha256: string
  browserSha256: string
}
const hash = /^[0-9a-f]{64}$/
export const wasmDir = 'web/wasm'
export const wasmFile = 'fukulow_client_core_bg.wasm'
export const glueFile = 'fukulow_client_core.js'
export const sha256File = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex')

export function parsePins(value: unknown): Pins {
  const pins = value as Partial<Pins> | null
  if (!pins || typeof pins !== 'object' || Object.keys(pins).length !== 4 ||
      typeof pins.parentSource !== 'string' || !isAbsolute(pins.parentSource) ||
      [pins.wasmSha256, pins.glueSha256, pins.browserSha256].some(x => typeof x !== 'string' || !hash.test(x))) {
    throw new Error('Expected only absolute parentSource, wasmSha256, glueSha256 and browserSha256')
  }
  return pins as Pins
}

export function assertLauncher({ platform, ubuntu, node, claim, session, job }: {
  platform: string; ubuntu: boolean; node: string; claim: string; session?: string; job?: string
}) {
  if (platform !== 'linux' || !ubuntu || node !== pilotNode) throw new Error(`Use #796 Ubuntu with Node ${pilotNode}`)
  const parsed = parseHostBusy(claim)
  if (!job || !session || parsed?.session !== session || parsed.jobs.length !== 1 || parsed.jobs[0] !== job) {
    throw new Error('Pilot requires its exclusive launcher HOST-BUSY claim')
  }
}

export function requireLauncher(root: string) {
  const busy = process.env.FUKULOW_HOST_BUSY
  const localBusy = join(root, 'runs/HOST-BUSY')
  if (busy && resolve(busy) !== localBusy && existsSync(localBusy)) throw new Error('Another HOST-BUSY marker is present')
  if (process.env.NODE_OPTIONS) throw new Error('Pilot requires an empty NODE_OPTIONS')
  assertLauncher({
    platform: process.platform, node: process.versions.node,
    ubuntu: process.platform === 'linux' && /^ID="?ubuntu"?$/m.test(readFileSync('/etc/os-release', 'utf8')),
    claim: busy ? readFileSync(busy, 'utf8') : '', session: process.env.FUKULOW_LAUNCH_SESSION, job: process.env.FUKULOW_LAUNCH_JOB,
  })
}

export function externalPath(root: string, path: string, fresh = false) {
  if (!isAbsolute(path)) throw new Error('Expected an absolute pilot path')
  const real = fresh ? join(realpathSync(dirname(path)), relative(dirname(path), path)) : realpathSync(path)
  const fromRoot = relative(realpathSync(root), real)
  if (!fromRoot.startsWith('../')) throw new Error('Pilot paths must be outside the worktree')
  if (fresh && existsSync(real)) throw new Error('Pilot output must be a new directory')
  return real
}

export function verifyImage(inspect = imageId) {
  if (inspect(parentImage, parentSha) !== parentImageId) throw new Error('Pinned P image ID mismatch')
}

export function readPilotPins(root: string, config: string): Pins {
  const pins = parsePins(JSON.parse(readFileSync(externalPath(root, config), 'utf8')))
  pins.parentSource = externalPath(root, pins.parentSource)
  verifyBrowser(root, pins.browserSha256)
  return pins
}

function verifyBrowser(root: string, expected: string) {
  const require = createRequire(import.meta.url)
  const pkg = require('@playwright/test/package.json')
  const playwrightCore = dirname(require.resolve('playwright-core/package.json'))
  const manifest = join(playwrightCore, 'browsers.json')
  const { browsers } = JSON.parse(readFileSync(manifest, 'utf8')) as {
    browsers: { name: string; revision: string; browserVersion: string }[]
  }
  const shell = browsers.find(entry => entry.name === 'chromium-headless-shell')
  if (pkg.version !== '1.65.1' || shell?.revision !== '1255' || shell.browserVersion !== browserVersion) {
    throw new Error('Use the pinned Playwright 1.65.1 Chromium headless shell revision 1255')
  }

  const override = process.env.PLAYWRIGHT_BROWSERS_PATH
  const cache = override === '0' ? join(playwrightCore, '.local-browsers') :
    override || join(process.env.XDG_CACHE_HOME || join(homedir(), '.cache'), 'ms-playwright')
  const executable = resolve(process.env.INIT_CWD || root, cache, `chromium_headless_shell-${shell.revision}`,
    'chrome-headless-shell-linux64', 'chrome-headless-shell')
  if (sha256File(executable) !== expected) throw new Error(`Pinned Chromium executable hash mismatch: ${executable}`)
}

export function verifyReceiveArtifacts(root: string, pins: Pins, sourceSha = parentSha) {
  const files = new Map(execFileSync('git', ['ls-tree', '-rz', sourceSha, 'web/src'], { cwd: root, encoding: 'utf8' })
    .split('\0').filter(Boolean).map(line => {
      const entry = /^100(?:644|755) blob ([0-9a-f]{40})\t(web\/src\/.+)$/.exec(line)
      if (!entry) throw new Error('Unexpected entry in pinned P source tree')
      return [entry[2].slice('web/src/'.length), entry[1]]
    }))
  const source = join(pins.parentSource, 'web/src')
  for (const entry of readdirSync(source, { recursive: true, withFileTypes: true })) {
    if (entry.isDirectory()) continue
    const path = join(entry.parentPath, entry.name)
    const name = relative(source, path)
    if (!entry.isFile()) throw new Error(`Non-regular file in P source archive: ${name}`)
    const data = readFileSync(path)
    const blob = createHash('sha1').update(`blob ${data.length}\0`).update(data).digest('hex')
    if (files.get(name) !== blob) throw new Error(`P source archive mismatch: ${name}`)
    files.delete(name)
  }
  if (files.size) throw new Error('P source archive is incomplete')
  for (const [name, expected] of [[wasmFile, pins.wasmSha256], [glueFile, pins.glueSha256]]) {
    if (sha256File(join(pins.parentSource, wasmDir, name)) !== expected) throw new Error(`P receive artifact mismatch: ${name}`)
  }
}

export function assertHousekeeping() {
  const affinity = allowedCpus(readFileSync('/proc/self/status', 'utf8'))
  if (cpuList(affinity) !== cpuList(sets796.housekeeping)) throw new Error('Pilot launcher must run on the #796 housekeeping CPUs')
}
