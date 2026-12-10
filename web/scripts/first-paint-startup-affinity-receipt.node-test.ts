import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { startupCgroup } from '../../load/startup-1367-diag/startup-scope.ts'
import { affinityReceiptFile, injectedAffinityFailure, recordStartupAffinity } from './first-paint-startup-affinity-receipt.ts'

test('affinity receipt counts checked scope members and threads, excluding proc entries that vanished', t => {
  const out = mkdtempSync(join(tmpdir(), 'fp1367-affinity-receipt-'))
  t.after(() => rmSync(out, { recursive: true, force: true }))
  const path = join(out, affinityReceiptFile)
  const owner = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa'
  const missing = () => { throw Object.assign(new Error('vanished'), { code: 'ENOENT' }) }
  const read = (file: string) => {
    if (file.endsWith('cpuset.cpus.effective')) return '1,3,5,9,11,13\n'
    if (file.endsWith('cgroup.procs')) return '42\n43\n44\n'
    if (file.endsWith('/49/status')) return missing()
    if (file.endsWith('/48/status')) return 'Cpus_allowed_list: 1,3,5\n'
    return 'Cpus_allowed_list: 1,3,5,9,11,13\n'
  }
  const list = (file: string) => file.includes('/44/') ? missing() :
    file.includes('/43/') ? ['43', '49'] : ['42', '48']

  assert.throws(() => recordStartupAffinity(out, 'after-launch', undefined, 42, owner, sets796.client,
    true, undefined, read, list), { message: injectedAffinityFailure })
  assert.equal(existsSync(path), false)
  recordStartupAffinity(out, 'page-setup', 5, 42, owner, sets796.client, false, undefined, read, list)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { owner, scope: startupCgroup(owner), boundary: 'page-setup',
    run: 5, worker: process.pid, leader: 42, effectiveCpus: '1,3,5,9,11,13', processCount: 2, threadCount: 3,
    narrowedThreads: [{ pid: 42, thread: 48, cpus: '1,3,5' }] })
})
