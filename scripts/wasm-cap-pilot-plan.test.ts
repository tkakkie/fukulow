import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { formatHostBusy } from '../load/launcher/host-busy.ts'
import { parsePilotArgs, workerScopeArgs } from '../web/scripts/run-wasm-cap-pilot.ts'
import { cacheEvidence } from '../web/scripts/wasm-cap-pilot/paint.ts'
import { assertLauncher, externalPath, parsePins, verifyImage } from '../web/scripts/wasm-cap-pilot/pins.ts'
import { parentImage, parentImageId, parentSha, pilotPlan } from '../web/scripts/wasm-cap-pilot/plan.ts'

test('pilot paint counterbalances fixed chunks and rotates cells with matched supplemental trace controls', () => {
  const paint = pilotPlan().filter(block => block.kind === 'paint')
  assert.equal(paint.length, 4)
  assert.deepEqual(paint.map(block => block.work.map(({ lane }) => lane).join('')), ['XYYX', 'YXXY', 'XYYX', 'YXXY'])
  for (const [index, block] of paint.entries()) {
    for (const unit of block.work) {
      assert.equal(unit.count, 20)
      assert.deepEqual(unit.cellOrder, [0, 1, 2, 3].map(cell => (cell + index) % 4))
    }
    for (const lane of ['X', 'Y']) {
      const units = block.work.filter(unit => unit.lane === lane)
      assert.equal(units.length, 2)
      assert.equal(units[0].traceOrder, undefined)
      assert.deepEqual(units[1].traceOrder, (lane === 'X') === (index % 2 === 0)
        ? ['trace', 'control'] : ['control', 'trace'])
    }
  }
})

test('pilot receive reserves ten main process positions with 500 trials each and two matched traces', () => {
  const receive = pilotPlan().filter(block => block.kind === 'receive')
  assert.equal(receive.length, 5)
  assert.deepEqual(receive.map(block => block.work.filter(unit => !unit.trace).map(unit => unit.lane).join('')),
    ['XY', 'YX', 'XY', 'YX', 'XY'])
  assert.deepEqual(receive[2].work.map(unit => `${unit.lane}:${unit.trace}`), ['X:false', 'X:true', 'Y:true', 'Y:false'])
  assert.equal(receive.flatMap(block => block.work).filter(unit => unit.trace).length, 2)
  assert.ok(receive.every(block => block.work.every(unit => unit.count === 500)))
  const rehearsal = pilotPlan(true)
  assert.deepEqual(rehearsal.map(block => block.work.map(unit => unit.count)), [[1, 1], [1, 1, 1, 1]])
  assert.equal(rehearsal[0].work.filter(unit => 'traceOrder' in unit).length, 2)
})

test('pilot refuses formal switches, extra overrides and missing launch authority', () => {
  for (const args of [[], ['--formal', 'pins', 'out'], ['--extend-c', 'pins', 'out'], ['--pilot', 'pins'],
    ['--pilot', 'pins', 'out', '--candidate'], ['--plan', 'pins']]) {
    assert.throws(() => parsePilotArgs(args), /Usage/)
  }
  const script = fileURLToPath(new URL('../web/scripts/run-wasm-cap-pilot.ts', import.meta.url))
  const result = spawnSync(process.execPath, [script, '--pilot', '/missing-pins', '/missing-output'], {
    encoding: 'utf8', env: { PATH: process.env.PATH },
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /exclusive launcher HOST-BUSY|Use #796 Ubuntu/)
  assert.doesNotMatch(result.stderr, /docker|missing-pins/)
})

test('pilot requires the exact Ubuntu version and exclusive job claim', () => {
  const base = {
    platform: 'linux', ubuntu: true, node: '26.13.1', job: 'pilot', session: 'session',
    claim: formatHostBusy('queue', ['pilot'], new Date(0), 'session'),
  }
  assert.doesNotThrow(() => assertLauncher(base))
  assert.throws(() => assertLauncher({ ...base, ubuntu: false }), /Ubuntu/)
  assert.throws(() => assertLauncher({ ...base, node: '26.13.0' }), /26\.13\.1/)
  assert.throws(() => assertLauncher({ ...base, session: 'another' }), /exclusive/)
  assert.throws(() => assertLauncher({ ...base, claim: formatHostBusy('queue', ['pilot', 'other'], new Date(0), 'session') }), /exclusive/)
})

test('the generated worker scope argv is authorized by the #796 polkit rule', () => {
  const source = readFileSync(new URL('../load/harness-core/boot-796/49-fukulow668-scopes.rules', import.meta.url), 'utf8')
  type Action = { id: string; lookup: (name: string) => string | undefined }
  let rule: ((action: Action, subject: { user: string }) => unknown) | undefined
  const yes = Symbol('YES')
  runInNewContext(source, { polkit: { Result: { YES: yes }, addRule: (fn: typeof rule) => { rule = fn } } })
  assert.ok(rule)

  const command = ['taskset', '-c', '8-13', process.execPath, 'worker.ts', 'job.json']
  const argv = workerScopeArgs(1, command)
  assert.ok(argv.includes('--scope'))
  assert.deepEqual(argv.slice(argv.indexOf('--') + 1), command)
  const unit = argv.find(arg => arg.startsWith('--unit='))?.slice('--unit='.length)
  const details: Record<string, string | undefined> = { verb: 'start', unit }
  assert.equal(rule({ id: 'org.freedesktop.systemd1.manage-units', lookup: name => details[name] },
    { user: 'MEASUREMENT_USER' }), yes)
})

test('pilot refuses alternate arm pins, an unexpected P image and output reuse', () => {
  const pins = { parentSource: '/p', wasmSha256: '0'.repeat(64), glueSha256: '1'.repeat(64), browserSha256: '2'.repeat(64) }
  assert.deepEqual(parsePins(pins), pins)
  assert.throws(() => parsePins({ ...pins, candidateImage: 'C' }), /Expected only/)
  assert.throws(() => parsePins({ ...pins, parentSource: './p' }), /absolute/)
  assert.throws(() => parsePins({ ...pins, wasmSha256: 'fake' }), /wasmSha256/)
  assert.doesNotThrow(() => verifyImage((image, sha) => {
    assert.equal(image, parentImage)
    assert.equal(sha, parentSha)
    return parentImageId
  }))
  assert.throws(() => verifyImage(() => 'sha256:' + 'f'.repeat(64)), /P image ID mismatch/)
  const root = fileURLToPath(new URL('..', import.meta.url))
  const dir = mkdtempSync(join(tmpdir(), 'pilot-path-'))
  try {
    assert.throws(() => externalPath(root, dir, true), /new directory/)
    assert.throws(() => externalPath(root, join(root, 'unused-output'), true), /outside the worktree/)
    const linkedRoot = join(dir, 'linked-root')
    symlinkSync(root, linkedRoot, 'dir')
    assert.throws(() => externalPath(root, join(linkedRoot, 'unused-output'), true), /outside the worktree/)
    assert.throws(() => externalPath(linkedRoot, join(root, 'AGENTS.md')), /outside the worktree/)
    assert.throws(() => externalPath(linkedRoot, join(linkedRoot, 'unused-output'), true), /outside the worktree/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('browser cache evidence requires a cold transfer and a same-asset warm hit', () => {
  const cold = { path: '/assets/p.wasm', transferSize: 220, encodedBodySize: 120, decodedBodySize: 300, responseEnd: 2 }
  const warm = { ...cold, transferSize: 0 }
  assert.equal(cacheEvidence([cold], [warm]), true)
  assert.equal(cacheEvidence([warm], [warm]), false)
  assert.equal(cacheEvidence([cold], [cold]), false)
  assert.equal(cacheEvidence([cold], [{ ...warm, path: '/assets/c.wasm' }]), false)
  assert.equal(cacheEvidence([cold], [{ ...warm, decodedBodySize: 0 }]), false)
  assert.equal(cacheEvidence([cold, cold], [warm]), false)
})
