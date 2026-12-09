import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { measurementSlice, sets796 } from '../../load/harness-core/frequency-layout.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'
import { affinityReceiptFile, injectedAffinityFailure } from './first-paint-startup-affinity-receipt.ts'
import { checkStartupGuardSmoke, startupSmokeCapturePath, startupSmokeEvidence } from './first-paint-startup-preflight-evidence.ts'
import { STARTUP_SERVICES } from './first-paint-startup-plan.ts'
import { recordStartupScope } from './first-paint-startup-scope-receipt.ts'

const owner = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
const scope = startupCgroup(owner)
const cpus = cpuList(sets796.client)

function fixture(t: TestContext) {
  const out = mkdtempSync(join(tmpdir(), 'fp1367-smoke-evidence-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const capture = join(out, 'capture')
  mkdirSync(capture)
  return { out, capture, json: (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value)) }
}

test('checks the separate worker placement and ordered affinity receipts in the owned matrix scope', t => {
  const { out, capture, json } = fixture(t)
  const saveScope = (group: string) => recordStartupScope(out, owner, path => path.endsWith('/cgroup') ? `0::${group}\n`
    : path.endsWith('/status') ? `Cpus_allowed_list: ${cpus}\n` : cpus + '\n')
  assert.throws(() => saveScope('/not-the-owned-scope'), /scope or effective CPUs/)
  const matrix = saveScope(scope)
  const worker = matrix.pid + 1
  const client = { pid: worker, cgroup: scope, cpuset: sets796.client, affinity: sets796.client }
  const placement = join(capture, 'client-placement.json')
  json(placement, client)
  json(startupSmokeCapturePath(out), { sampling: false, worker, documentStatus: 200, reachedTimeline: true })
  const server = { role: 'server', parent: measurementSlice, cgroup: `/${measurementSlice}/docker-fixture.scope`,
    expected: sets796.server, configured: sets796.server, effective: sets796.server, process: sets796.server }
  writeFileSync(join(capture, 'server-placement.jsonl'), STARTUP_SERVICES.map(service => JSON.stringify({ ...server, service })).join('\n'))
  const receipts = ['after-launch', 'page-setup', 'after-capture', 'before-close'].map((boundary, i) => ({
    boundary, run: i === 1 || i === 2 ? 1 : undefined, owner, scope, worker, leader: worker + 1,
    processCount: 3, threadCount: 7, effectiveCpus: cpus,
  }))
  const affinity = join(capture, affinityReceiptFile)
  const save = () => writeFileSync(affinity, receipts.map(row => JSON.stringify(row)).join('\n'))
  save()
  const evidence = startupSmokeEvidence(out, owner, true)
  assert.deepEqual(evidence.scope, matrix)
  assert.deepEqual(evidence.clientPlacement, client)
  for (const wrong of [{ pid: matrix.pid }, { cgroup: '/foreign.scope' }, { cpuset: [0] }, { affinity: [0] }]) {
    json(placement, { ...client, ...wrong })
    assert.throws(() => startupSmokeEvidence(out, owner, true), /placement receipts/)
  }
  json(placement, client)
  receipts.pop()
  save()
  assert.throws(() => startupSmokeEvidence(out, owner, true), /boundary receipts/)
  assert.doesNotThrow(() => startupSmokeEvidence(out, owner, false))
  receipts[1].effectiveCpus = '0'
  save()
  assert.throws(() => startupSmokeEvidence(out, owner, false), /boundary receipts/)
})

test('the guard check requires both the injected reader error and an empty capture history', t => {
  const { out, capture, json } = fixture(t)
  const failure = `Chromium guard: Error: ${injectedAffinityFailure}`
  const manifest = join(out, 'matrix.json')
  json(manifest, { outcome: 'INVALID', owner, sampling: false, failure })
  writeFileSync(join(capture, 'run.log'), failure)
  assert.equal(checkStartupGuardSmoke(out, owner).matrixOutcome, 'INVALID')
  json(manifest, { outcome: 'INVALID', owner, sampling: false, failure: 'unrelated error' })
  assert.throws(() => checkStartupGuardSmoke(out, owner), /did not stop/)
  json(manifest, { outcome: 'INVALID', owner, sampling: false, failure })
  json(startupSmokeCapturePath(out), { sampling: false })
  assert.throws(() => checkStartupGuardSmoke(out, owner), /did not stop/)
})
