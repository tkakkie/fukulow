// Formal Ubuntu work requires the maintainer's separate go and the host pre-run procedure.
// node web/scripts/run-wasm-cap-comparison.ts --dry-run [parent-revision candidate-revision]
// node web/scripts/run-wasm-cap-comparison.ts --rehearsal <new-rehearsal-dir> <parent-revision> <candidate-revision>
// node web/scripts/run-wasm-cap-comparison.ts --formal <rehearsed-run-dir> <new-formal-dir>
// node web/scripts/run-wasm-cap-comparison.ts --extend-c <rehearsed-run-dir> <existing-formal-dir>
import { execFileSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { parseHostBusy } from '../../load/launcher/host-busy.ts'
import type { CellSummary } from './first-paint-summary.ts'
import { arms, compareCExtension, compareDirectory, extendedRounds, initialRounds, navigationsPerCell } from './compare-wasm-cap.ts'
import { checkFirstPaintEligibility } from './first-paint-eligibility.ts'
import { buildArmImages, imageId, type Images, type Pins } from './wasm-cap-arm-images.ts'

const project = 'fukulow-security-wasm-cap'
const cExtensionOutput = 'comparison-c-round-9.json'
const root = fileURLToPath(new URL('../..', import.meta.url))
type Arm = typeof arms[number]
const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'))
const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' })
const sourcePin = (ref: string) => execFileSync('git', ['rev-parse', '--verify', '--end-of-options', ref + '^{commit}'], {
  cwd: root, encoding: 'utf8',
}).trim()

function sourcePins(parent: string, candidate: string): Pins {
  const P = sourcePin(parent)
  const C = sourcePin(candidate)
  const base = execFileSync('git', ['merge-base', P, C], { cwd: root, encoding: 'utf8' }).trim()
  if (base !== P || C === P) throw new Error('C must include L3 on P')
  return { P, C, U: P }
}

export function assertHostIdle(paths: string[]) {
  for (const path of paths) {
    if (existsSync(path)) throw new Error(`Host busy (${path})`)
  }
}

export function roundOrder(round: number) {
  return { firstPaint: arms.map((_, i) => arms[(i + round - 1) % arms.length]),
    receive: round > initialRounds ? [] : round % 2 ? ['P', 'C'] as const : ['C', 'P'] as const }
}

export function cExtensionOrder(round: number) {
  return roundOrder(round).firstPaint.filter(arm => arm !== 'U')
}

function plan(pins: Pins) {
  const format = (round: number) => {
    const { firstPaint, receive } = roundOrder(round)
    return `  ${round}: first paint ${firstPaint.join(' → ')}${receive.length ? ` | receive ${receive.join(' → ')}` : ''}`
  }
  return [
    'Ubuntu #1308 plan (separate maintainer go required)',
    `  P build: ${pins.P} + shared init mark`,
    `  C build: ${pins.C} (L3 on P) + shared init mark`,
    `  U build: ${pins.U} + shared init mark + 259523–262144 B gzip-6 Wasm. Embed U dist in the P server image.`,
    '  Use the same locked production web build for every dist. Embed each once and pin its image digest.',
    `  Run via load/launch.ts with workload label com.docker.compose.project=${project}.`,
    `  Rehearsal workload: --rehearsal <new-rehearsal-dir> ${pins.P} ${pins.C}`,
    '  Formal workload: --formal <rehearsed-run-dir> <new-formal-dir>',
    '  Rehearsal: First paint P → C → U. Check eligibility and capture transfer on Caddy and nginx for each image.',
    `  Formal: ${navigationsPerCell} navigations per cell across both routes, cold/warm and unthrottled/throttled.`,
    '  Receive: P maps to B and C maps to W. Use --core wasm --values prod.',
    ...Array.from({ length: initialRounds }, (_, index) => format(index + 1)),
    '  Extend first paint only if INCONCLUSIVE with no MISSED row after round 5.',
    ...Array.from({ length: extendedRounds - initialRounds }, (_, index) => format(index + initialRounds + 1)),
    '  Maintainer-approved C-only extension: --extend-c <rehearsed-run-dir> <existing-formal-dir>',
    '  Compare FCP, Timeline, Wasm init, and C receive. Record transfer deltas separately.',
  ].join('\n')
}

function runLogged(log: string, args: string[], cwd: string, env: NodeJS.ProcessEnv = {}) {
  const fd = openSync(log, 'wx')
  try {
    execFileSync(process.execPath, args, { cwd, env: { ...process.env, ...env }, stdio: ['ignore', fd, fd] })
  } finally {
    closeSync(fd)
  }
}

export function firstPaintEnv(out: string, image: Images[Arm], rehearsal: boolean): NodeJS.ProcessEnv {
  return {
    FIRST_PAINT_EXTERNAL: '0', FIRST_PAINT_DOMAIN: 'localhost', FIRST_PAINT_PROJECT: project,
    FIRST_PAINT_IMAGE: image.image, FIRST_PAINT_SOURCE_SHA: image.sha, FIRST_PAINT_IMAGE_DIGEST: image.id,
    // Unset, not empty: an empty startup fault is rejected, and only an absent one disables startup capture.
    FIRST_PAINT_OUT: out, FIRST_PAINT_SCENARIO: 'load', FIRST_PAINT_STARTUP_FAULT: undefined, FIRST_PAINT_RTT_MS: '',
    FIRST_PAINT_RUNS: String(rehearsal ? 1 : navigationsPerCell), FIRST_PAINT_WARMUP: '12',
  }
}

function firstPaint(out: string, image: Images[Arm], rehearsal: boolean) {
  mkdirSync(out, { recursive: true })
  assertImageUnchanged(image)
  runLogged(join(out, 'run.log'), ['web/scripts/first-paint.ts'], root, firstPaintEnv(out, image, rehearsal))
  const result = read(join(out, 'results.json')) as { summaries: CellSummary[]; imageDigest: string; sourceSha: string }
  assertFirstPaintProvenance(result, image)
  const eligibility = checkFirstPaintEligibility([result])
  if (!eligibility.ok) throw new Error(eligibility.failures.join('\n'))
  assertImageUnchanged(image)
  if (rehearsal && result.summaries.some(cell => cell.wasmInitMs?.observed !== cell.runs)) {
    throw new Error('Rehearsal is missing Wasm-init timings')
  }
}

function assertImageUnchanged(image: Images[Arm]) {
  if (imageId(image.image, image.sha) !== image.id) throw new Error(`Image changed: ${image.image}`)
}

function assertFirstPaintProvenance(result: { imageDigest: string; sourceSha: string }, image: Images[Arm]) {
  if (result.imageDigest !== image.id || result.sourceSha !== image.sha) throw new Error('First-paint provenance mismatch')
}

function rehearse(out: string, pins: Pins) {
  mkdirSync(out)
  const images = buildArmImages(root, out, pins)
  const transfer = join(out, 'transfer')
  mkdirSync(transfer)
  for (const arm of arms) {
    firstPaint(join(out, 'rehearsal', arm), images[arm], true)
    try {
      if (imageId(images[arm].image, images[arm].sha) !== images[arm].id) throw new Error('Transfer image changed')
      runLogged(join(transfer, arm + '.log'), ['scripts/check-compose-security.ts'], root, {
        CHECK_COMPOSE_PROJECT: project, CHECK_COMPOSE_IMAGE: images[arm].id, CHECK_COMPOSE_TRANSFER_OUT: join(transfer, arm + '.json'),
      })
    } catch (error) {
      write(join(transfer, arm + '-error.json'), { error: String(error) })
    }
  }
  if (arms.every(arm => existsSync(join(transfer, arm + '.json')))) {
    runLogged(join(transfer, 'summary.json'), ['web/scripts/wasm-cap-transfer.ts', transfer], root)
  }
  write(join(out, 'rehearsal.json'), { images, pins })
}

function rehearsedImages(rehearsal: string) {
  const { images } = read(join(rehearsal, 'rehearsal.json')) as { images: Images }
  const eligibility = checkFirstPaintEligibility(arms.map(arm => read(join(rehearsal, 'rehearsal', arm, 'results.json'))))
  if (!eligibility.ok) throw new Error(eligibility.failures.join('\n'))
  return images
}

function firstPaintRound(out: string, images: Images, number: number, order: readonly Arm[]) {
  for (const arm of order) firstPaint(join(out, 'fp', arm, `round-${number}`), images[arm], false)
}

function formal(rehearsal: string, out: string) {
  const images = rehearsedImages(rehearsal)
  mkdirSync(out)
  mkdirSync(join(out, 'fp'))
  function round(number: number) {
    const order = roundOrder(number)
    firstPaintRound(out, images, number, order.firstPaint)
    for (const arm of order.receive) {
      const receive = join(out, 'receive', arm)
      mkdirSync(receive, { recursive: true })
      runLogged(join(receive, `round-${number}.log`), [
        '--expose-gc', 'web/scripts/measure-wasm-core.ts', '--core', 'wasm', '--values', 'prod',
        '--arm', arm === 'P' ? 'B' : 'W', '--round', String(number), '--out', receive,
      ], join(rehearsal, 'source', arm))
    }
  }
  for (let number = 1; number <= initialRounds; number++) round(number)
  const initial = compareDirectory(out)
  write(join(out, 'comparison-round-5.json'), initial)
  if (!initial.extension) return
  for (let number = initialRounds + 1; number <= extendedRounds; number++) round(number)
  write(join(out, 'comparison-round-9.json'), compareDirectory(out))
}

export function validateCExtension(out: string) {
  if (readdirSync(out).includes(cExtensionOutput)) throw new Error(`Extension output already exists: ${cExtensionOutput}`)
  const initial = read(join(out, 'comparison-round-5.json')) as ReturnType<typeof compareDirectory>
  if (initial?.extension !== false) throw new Error('Round-five comparison must have extension: false')
  if (initial.C !== 'MET' && initial.C !== 'INCONCLUSIVE') throw new Error('Round-five C must have no MISSED result')
  const expected = Array.from({ length: initialRounds }, (_, index) => `round-${index + 1}`)
  for (const arm of arms) {
    const rounds = readdirSync(join(out, 'fp', arm)).filter(name => /^round-\d+$/.test(name))
    if (rounds.length !== expected.length || !expected.every(round => rounds.includes(round))) {
      throw new Error(`${arm}: expected exactly first-paint rounds 1–5`)
    }
  }
  const checked = compareDirectory(out)
  if (!checked.receive) throw new Error('C extension requires the five formal receive rounds')
  if (!isDeepStrictEqual(initial, JSON.parse(JSON.stringify(checked)))) {
    throw new Error('Round-five comparison differs from the formal results')
  }
  return initial
}

// U is carried forward into the extended report, so its five rounds are checked too.
export function assertFormalProvenance(out: string, images: Images) {
  for (const arm of arms) {
    for (let number = 1; number <= initialRounds; number++) {
      assertFirstPaintProvenance(read(join(out, 'fp', arm, `round-${number}`, 'results.json')), images[arm])
    }
  }
}

function extendC(rehearsal: string, out: string) {
  const initial = validateCExtension(out)
  const images = rehearsedImages(rehearsal)
  assertFormalProvenance(out, images)
  for (const arm of ['P', 'C'] as const) assertImageUnchanged(images[arm])
  for (let number = initialRounds + 1; number <= extendedRounds; number++) {
    firstPaintRound(out, images, number, cExtensionOrder(number))
  }
  write(join(out, cExtensionOutput), compareCExtension(out, initial))
}

if (import.meta.main) {
  const [mode = '--dry-run', ...args] = process.argv.slice(2)
  const busy = join(root, 'runs/HOST-BUSY')
  const busyPaths = [busy, ...(process.env.FUKULOW_HOST_BUSY ? [resolve(process.env.FUKULOW_HOST_BUSY)] : [])]
  if (mode === '--dry-run' && (args.length === 0 || args.length === 2)) {
    assertHostIdle(busyPaths)
    console.log(plan(sourcePins(args[0] ?? '6aadf59b', args[1] ?? 'codex/1308-l3-revive')))
  } else if ((mode === '--rehearsal' && args.length === 3) ||
      ((mode === '--formal' || mode === '--extend-c') && args.length === 2)) {
    if (process.platform !== 'linux') throw new Error('This runner executes only on the approved Ubuntu host')
    if (process.versions.node !== readFileSync(join(root, '.node-version'), 'utf8').trim()) {
      throw new Error('Use the pinned Node version')
    }
    const { FUKULOW_HOST_BUSY: launcherBusy, FUKULOW_LAUNCH_JOB: job, FUKULOW_LAUNCH_SESSION: session } = process.env
    if (!launcherBusy || !job || !session) {
      assertHostIdle(busyPaths)
      throw new Error('Launch the workload through the Ubuntu measurement launcher')
    }
    const claimPath = resolve(launcherBusy)
    assertHostIdle(busyPaths.filter(path => path !== claimPath))
    const claim = parseHostBusy(readFileSync(claimPath, 'utf8'))
    if (!claim || claim.session !== session || claim.jobs.length !== 1 || claim.jobs[0] !== job) {
      throw new Error('The current workload needs an exclusive launcher HOST-BUSY claim')
    }
    if (mode === '--rehearsal') rehearse(resolve(args[0]), sourcePins(args[1], args[2]))
    else if (mode === '--formal') formal(resolve(args[0]), resolve(args[1]))
    else extendC(resolve(args[0]), resolve(args[1]))
  } else {
    throw new Error('Usage: --dry-run [P C] | --rehearsal <new-rehearsal-dir> P C | --formal <rehearsed-run-dir> <new-formal-dir> | --extend-c <rehearsed-run-dir> <existing-formal-dir>')
  }
}
