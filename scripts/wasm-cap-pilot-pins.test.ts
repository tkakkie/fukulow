import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { glueFile, readPilotPins, sha256File, verifyReceiveArtifacts, wasmDir, wasmFile } from '../web/scripts/wasm-cap-pilot/pins.ts'

const root = fileURLToPath(new URL('..', import.meta.url))

test('pilot setup checks the browser executable in PLAYWRIGHT_BROWSERS_PATH', t => {
  const dir = mkdtempSync(join(tmpdir(), 'pilot-browser-'))
  const previous = process.env.PLAYWRIGHT_BROWSERS_PATH
  t.after(() => {
    if (previous === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH
    else process.env.PLAYWRIGHT_BROWSERS_PATH = previous
    rmSync(dir, { recursive: true, force: true })
  })
  process.env.PLAYWRIGHT_BROWSERS_PATH = join(dir, 'browsers')
  const executable = join(dir, 'browsers/chromium_headless_shell-1255/chrome-headless-shell-linux64/chrome-headless-shell')
  mkdirSync(dirname(executable), { recursive: true })
  writeFileSync(executable, 'pinned browser')
  const pins = {
    parentSource: dir, wasmSha256: '0'.repeat(64), glueSha256: '1'.repeat(64), browserSha256: sha256File(executable),
  }
  const config = join(dir, 'pins.json')
  writeFileSync(config, JSON.stringify(pins))
  assert.equal(readPilotPins(root, config).browserSha256, pins.browserSha256)

  appendFileSync(executable, 'modified browser')
  assert.throws(() => readPilotPins(root, config), /Pinned Chromium executable hash mismatch/)
})

test('receive provenance rejects source and artifact changes', async t => {
  const parentSource = mkdtempSync(join(tmpdir(), 'pilot-source-'))
  const repo = mkdtempSync(join(tmpdir(), 'pilot-repo-'))
  t.after(() => { rmSync(parentSource, { recursive: true, force: true }); rmSync(repo, { recursive: true, force: true }) })
  // A fixture repo keeps the test independent of the pinned P commit, which shallow CI checkouts lack.
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=pilot', '-c', 'user.email=pilot@example.invalid',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd: repo, encoding: 'utf8' }).trim()
  git('init', '-q', '--template=')
  mkdirSync(join(repo, 'web/src/nested'), { recursive: true })
  writeFileSync(join(repo, 'web/src/api.ts'), 'export const api = 1\n')
  writeFileSync(join(repo, 'web/src/nested/view.ts'), 'export const view = 2\n')
  git('add', 'web/src')
  git('commit', '-q', '-m', 'fixture')
  const sha = git('rev-parse', 'HEAD')
  const archive = execFileSync('git', ['archive', sha, 'web/src'], { cwd: repo })
  execFileSync('tar', ['-xf', '-', '-C', parentSource], { input: archive })
  const wasm = join(parentSource, wasmDir, wasmFile)
  const glue = join(parentSource, wasmDir, glueFile)
  mkdirSync(dirname(wasm), { recursive: true })
  writeFileSync(wasm, 'pinned wasm')
  writeFileSync(glue, 'pinned glue')
  const pins = { parentSource, wasmSha256: sha256File(wasm), glueSha256: sha256File(glue), browserSha256: '0'.repeat(64) }
  assert.doesNotThrow(() => verifyReceiveArtifacts(repo, pins, sha))

  const source = join(parentSource, 'web/src/api.ts')
  const original = readFileSync(source)
  await t.test('modified web/src file', child => {
    child.after(() => writeFileSync(source, original))
    appendFileSync(source, '\n// changed\n')
    assert.throws(() => verifyReceiveArtifacts(repo, pins, sha), /P source archive mismatch: api\.ts/)
  })
  await t.test('missing web/src file', child => {
    child.after(() => writeFileSync(source, original))
    rmSync(source)
    assert.throws(() => verifyReceiveArtifacts(repo, pins, sha), /P source archive is incomplete/)
  })
  await t.test('extra web/src file', child => {
    const extra = join(parentSource, 'web/src/pilot-extra.ts')
    child.after(() => rmSync(extra))
    writeFileSync(extra, 'export {}\n')
    assert.throws(() => verifyReceiveArtifacts(repo, pins, sha), /P source archive mismatch: pilot-extra\.ts/)
  })
  await t.test('mismatched wasmSha256', () => {
    assert.throws(() => verifyReceiveArtifacts(repo, { ...pins, wasmSha256: pins.glueSha256 }, sha),
      /P receive artifact mismatch: fukulow_client_core_bg\.wasm/)
  })
  await t.test('mismatched glueSha256', () => {
    assert.throws(() => verifyReceiveArtifacts(repo, { ...pins, glueSha256: pins.wasmSha256 }, sha),
      /P receive artifact mismatch: fukulow_client_core\.js/)
  })
})
