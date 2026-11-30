// Run under the Mac launcher after the applicable go.
// node web/scripts/first-paint-startup-matrix.ts config.json --rehearsal
// node web/scripts/first-paint-startup-matrix.ts config.json --formal <fp-gate.sh> <rehearsal-dir>
// Config supplies out, seed (uint32), hostGuard (#955 runner with findForeign), and images.A/B (image, sha).
import { execFileSync, spawnSync } from 'node:child_process'
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { loadavg } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import { STARTUP_PATHS, STARTUP_PROFILES } from './first-paint-startup-cells.ts'

const conditions = {
  F0: 'none', D1: 'delay:250', D2: 'delay:1000', D3: 'delay:3000', D4: 'delay:9000',
  E1: 'status:500', E2: 'status:503', E3: 'abort', E4: 'invalid', T1: 'hang',
} as const
const arms = ['B', 'A'] as const
const baselineSha = '6b425ae9821a1baa3745f5c42e1faa3520d5fd1a'
const project = 'fukulow-fp1173'
const scoredRuns = 5
const warmupRuns = 12

type Config = {
  out: string
  seed: number
  hostGuard: string
  images: Record<typeof arms[number], { image: string; sha: string }>
}

export function startupMatrix(seed: number, rounds: number) {
  const cells = arms.flatMap((arm) => Object.entries(conditions)
    .filter(([condition]) => arm === 'A' || condition === 'F0')
    .flatMap(([condition, fault]) => STARTUP_PATHS.flatMap((path) =>
      STARTUP_PROFILES.map((profile) => ({ arm, condition, fault, path, profile })),
    )),
  )
  let state = seed
  return Array.from({ length: rounds }, () => {
    const order = [...cells]
    for (let i = order.length - 1; i > 0; i--) {
      state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0
      const j = Math.floor(state / 2 ** 32 * (i + 1))
      ;[order[i], order[j]] = [order[j], order[i]]
    }
    return order
  })
}

function command(file: string, args: string[]) {
  return execFileSync(file, args, { encoding: 'utf8' }).trim()
}

function inspectImage({ image, sha }: Config['images']['A']) {
  const [id, revision] = command('docker', ['image', 'inspect', '--format',
    '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}', image]).split(' ')
  if (!/^sha256:[a-f0-9]{64}$/.test(id) || revision !== sha) throw new Error(`Unexpected image revision for ${image}`)
  return id
}

async function main() {
  const [configPath, mode, gate, rehearsalDir] = process.argv.slice(2)
  if (!configPath || (mode !== '--rehearsal' && mode !== '--formal') || (mode === '--formal' && (!gate || !rehearsalDir))) {
    throw new Error('Usage: first-paint-startup-matrix.ts config.json --rehearsal | --formal <fp-gate.sh> <rehearsal-dir>')
  }
  if (process.platform !== 'darwin') throw new Error('The #1173 matrix requires the Mac launcher')
  const config: Config = JSON.parse(readFileSync(configPath, 'utf8'))
  if (!Number.isInteger(config.seed) || config.seed < 0 || config.seed > 0xffff_ffff) throw new Error('Expected a uint32 shuffle seed')
  if (config.images.B.sha !== baselineSha || !/^[a-f0-9]{40}$/.test(config.images.A.sha)) throw new Error('Unexpected source pins')

  const { FUKULOW_HOST_BUSY: busy, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = process.env
  function assertClaim() {
    const claim = busy ? parseHostBusy(readFileSync(busy, 'utf8')) : null
    if (!claim || !job || !claim.jobs.includes(job) || claim.session !== session) throw new Error('Mac launcher HOST-BUSY claim required')
  }
  assertClaim()
  const { findForeign } = await import(pathToFileURL(resolve(config.hostGuard)).href) as {
    findForeign: (comm: string, args: string, self: number) => string[]
  }
  function hostFailures() {
    assertClaim()
    const ps = (column: string) => command('ps', ['-ww', '-axo', `pid=,ppid=,${column}=`])
    const failures = findForeign(ps('comm'), ps('args'), process.pid)
    const load = loadavg()[0]
    if (load > 3) failures.push(`load1 ${load} > 3`)
    if (!command('pmset', ['-g', 'batt']).includes("'AC Power'")) failures.push('AC power missing')
    if (command('docker', ['ps', '-q'])) failures.push('containers running between cells')
    return failures
  }

  const rehearsal = mode === '--rehearsal'
  const order = startupMatrix(config.seed, rehearsal ? 1 : 3)
  if (!rehearsal) execFileSync(gate, ['--reh', rehearsalDir, '--expect', String(order[0].length)], { stdio: 'inherit' })
  const images = { B: inspectImage(config.images.B), A: inspectImage(config.images.A) }
  const output = resolve(config.out)
  mkdirSync(output)
  const attempts: Array<{ round: number; attempt: number; hostFailures: string[] }> = []
  function record() {
    writeFileSync(join(output, 'matrix.json'), JSON.stringify({
      mode, seed: config.seed, order, attempts, images, pins: config.images, scoredRuns, warmupRuns,
    }, null, 2))
  }
  record()

  const harness = fileURLToPath(new URL('./first-paint.ts', import.meta.url))
  const cwd = fileURLToPath(new URL('../..', import.meta.url))
  let voids = 0
  for (const [index, round] of order.entries()) {
    for (let attempt = 1; ; attempt++) {
      const result = { round: index + 1, attempt, hostFailures: hostFailures() }
      attempts.push(result)
      record()
      for (const cell of round) {
        if (result.hostFailures.length) break
        const out = join(output, `r${index + 1}-${attempt}-${cell.arm}-${cell.condition}-${cell.path === '/' ? 'root' : 'channel'}-${cell.profile}`)
        mkdirSync(out)
        const pin = config.images[cell.arm]
        if (inspectImage(pin) !== images[cell.arm]) throw new Error(`Image changed for arm ${cell.arm}`)
        const log = openSync(join(out, 'run.log'), 'wx')
        try {
          const child = spawnSync(process.execPath, [harness], { cwd, stdio: ['ignore', log, log], env: {
            ...process.env, FIRST_PAINT_EXTERNAL: '0', FIRST_PAINT_DOMAIN: 'localhost', FIRST_PAINT_PROJECT: project,
            FIRST_PAINT_OUT: out, FIRST_PAINT_IMAGE: pin.image, FIRST_PAINT_SOURCE_SHA: '', FIRST_PAINT_IMAGE_DIGEST: '',
            FIRST_PAINT_RTT_MS: '', FIRST_PAINT_WARMUP: String(warmupRuns), FIRST_PAINT_RUNS: String(scoredRuns),
            FIRST_PAINT_SCENARIO: cell.path, FIRST_PAINT_STARTUP_ARM: cell.arm,
            FIRST_PAINT_STARTUP_PROFILE: cell.profile, FIRST_PAINT_STARTUP_FAULT: cell.fault,
          } })
          if (child.status !== 0) throw child.error ?? new Error(`Harness failed for ${cell.arm}/${cell.condition}`)
          const report = JSON.parse(readFileSync(join(out, 'results.json'), 'utf8'))
          if (report.sourceSha !== pin.sha || inspectImage(pin) !== images[cell.arm]) {
            throw new Error(`Image provenance changed for arm ${cell.arm}`)
          }
        } finally {
          closeSync(log)
        }
        result.hostFailures = hostFailures()
        record()
      }
      if (!result.hostFailures.length) break
      if (rehearsal || ++voids > 1) throw new Error('Host guard voided the matrix')
    }
  }
}

if (import.meta.main) await main()
