import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { prefetchHostFilename } from './first-paint-1343-host-record.ts'
import { check1343Rehearsal } from './first-paint-1343-rehearsal-gate.ts'
import { verdict1343 } from './first-paint-1343-verdict.ts'
import { pins, timelinePath, writeResults } from './first-paint-1343-test-fixture.ts'

const criteria = ['browser-and-host-conditions', 'zero-probes', 'zero-speculative-retries', 'zero-queued-work-after-cancel']
const selection = 'rtt80-d50-after'
const cancel = 'rtt80-d50-move-after'

function output(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'fp1343-capture-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function statuses(dir: string) {
  const report = verdict1343(dir, pins.candidateSha)
  assert.ok(!('refused' in report))
  return Object.fromEntries(report.checks.filter(check => criteria.includes(check.id)).map(check => [check.id, check.status]))
}

test('complete clean records pass all four criteria', t => {
  const dir = output(t)
  writeResults(dir, 'formal')
  assert.deepEqual(statuses(dir), Object.fromEntries(criteria.map(id => [id, 'PASS'])))
})

test('a probe fails independently of whether the captured GETs all have attribution', t => {
  const dir = output(t)
  writeResults(dir, 'formal', ({ directory }, _, [run]) => {
    if (directory !== selection) return
    const capture = run.prefetchEvidence!.capture!
    capture.requests[0].purpose = 'probe'
    capture.networkGets.push({ id: 'unknown', url: 'https://fixture.test/unknown', source: 'XHR', reason: null, redirected: false })
  })
  assert.equal(statuses(dir)['zero-probes'], 'FAIL')
})

test('an unaccounted GET or truncated network ledger makes zero probes unverifiable', t => {
  const dir = output(t)
  for (const truncate of [false, true]) {
    writeResults(dir, 'formal', ({ directory }, _, [run]) => {
      if (directory !== selection) return
      const { networkGets } = run.prefetchEvidence!.capture!
      if (truncate) networkGets.pop()
      else networkGets.push({ id: 'unknown', url: 'https://fixture.test/unknown', source: 'Fetch', reason: null, redirected: false })
    })
    assert.equal(statuses(dir)['zero-probes'], 'UNVERIFIABLE')
  }
})

test('attempt two and two separate requests claiming attempt one both fail the retry criterion', t => {
  const dir = output(t)
  for (const duplicateAttempt of [false, true]) {
    writeResults(dir, 'formal', ({ directory }, _, [run]) => {
      if (directory !== selection) return
      const e = run.prefetchEvidence!
      const capture = e.capture!
      const first = capture.requests[1]
      if (!duplicateAttempt) {
        first.lineage!.attempt = 2
        return
      }
      capture.requests.push({ ...first, id: 3, at: first.at + 1 })
      capture.fetchGets.push({ ...capture.fetchGets[1], requestId: 3 })
      capture.networkGets.push({ ...capture.networkGets[2], id: '3' })
      e.counts[timelinePath].speculative.started++
      e.requests++
    })
    assert.equal(statuses(dir)['zero-speculative-retries'], 'FAIL')
  }
})

test('missing request IDs or lineage make zero retries unverifiable', t => {
  const dir = output(t)
  for (const removeId of [false, true]) {
    writeResults(dir, 'formal', ({ directory }, _, [run]) => {
      if (directory !== selection) return
      const request = run.prefetchEvidence!.capture!.requests[1]
      if (removeId) Reflect.deleteProperty(request, 'id')
      else request.lineage = null
    })
    assert.equal(statuses(dir)['zero-speculative-retries'], 'UNVERIFIABLE')
  }
})

test('one existing 80/250 ms request can drain after cancel, with no queued work', t => {
  const dir = output(t)
  for (const rtt of [80, 250]) {
    writeResults(dir, 'formal', ({ directory }, _, [run]) => {
      if (directory !== `rtt${rtt}-d50-move-after`) return
      const e = run.prefetchEvidence!
      const capture = e.capture!
      capture.requests.push({
        id: 2, url: capture.targetTimeline, reason: 'speculative', purpose: 'speculative',
        at: capture.startedAt + 1, lineage: { intentId: 1, attempt: 1 }, afterCancel: false, aborted: true,
      })
      capture.fetchGets.push({ url: capture.targetTimeline, requestId: 2, reason: null })
      capture.cancel!.atCancel.inFlight = 1
      e.counts[timelinePath] = { speculative: { started: 1, completed: 0, aborted: 1, serverResponded: 0 } }
      e.requests++
      e.aborted++
      e.firstPages++
      e.pages.push({ reason: 'speculative', started: -49, ended: 1, headers: null, aborted: true })
      run.cancelledFirstPageCalls = [{ outcome: 'aborted', inFlightAtCancel: true }]
    })
    const report = verdict1343(dir, pins.candidateSha)
    assert.ok(!('refused' in report))
    for (const id of ['zero-queued-work-after-cancel', `rtt${rtt}-d50-move/cancel-extra-gets`]) {
      assert.equal(report.checks.find(check => check.id === id)?.status, 'PASS', id)
    }
  }
})

test('cancel work fails for retained timers, callbacks, queued fetches, in-flight requests or later starts', t => {
  const dir = output(t)
  for (const violation of ['timers', 'callbacks', 'queuedFetches', 'inFlight', 'late', 'late ordinary'] as const) {
    writeResults(dir, 'formal', ({ directory }, _, [run]) => {
      if (directory !== cancel) return
      const e = run.prefetchEvidence!
      const capture = e.capture!
      if (violation !== 'late' && violation !== 'late ordinary') {
        capture.cancel![violation === 'inFlight' ? 'atEnd' : 'atCancel'][violation] = 1
        return
      }
      const speculative = violation === 'late'
      const reason = speculative ? 'speculative' : 'normal'
      capture.requests.push({
        id: 2, url: capture.targetTimeline, reason, purpose: speculative ? 'speculative' : 'ordinary',
        at: capture.cancelledAt!, lineage: speculative ? { intentId: 1, attempt: 1 } : null, afterCancel: true, aborted: false,
      })
      capture.fetchGets.push({ url: capture.targetTimeline, requestId: 2, reason: null })
      capture.networkGets.push({ id: '2', url: capture.targetTimeline, source: 'Fetch', reason: null, redirected: false })
      e.counts[timelinePath] = { [reason]: { started: 1, completed: 1, aborted: 0, serverResponded: 1 } }
      e.requests++
      e.completed++
    })
    assert.equal(statuses(dir)['zero-queued-work-after-cancel'], 'FAIL', violation)
  }
})

test('the cancel criterion requires both snapshots spanning the original two-second window', t => {
  const dir = output(t)
  for (const missing of [false, true]) {
    writeResults(dir, 'formal', ({ directory }, _, [run]) => {
      if (directory !== cancel) return
      const capture = run.prefetchEvidence!.capture!
      if (missing) capture.cancel = null
      else capture.cancel!.atEnd.at = capture.cancelledAt! + 1_999
    })
    assert.equal(statuses(dir)['zero-queued-work-after-cancel'], 'UNVERIFIABLE')
  }
})

test('measured host violations fail and arm mismatches or malformed records are unverifiable', t => {
  const dir = output(t)
  for (const violation of ['idle', 'marker', 'affinity', 'affinity-before', 'build', 'product-suffix', 'early-after', 'late-before', 'malformed'] as const) {
    writeResults(dir, 'formal', ({ directory }, _result, _runs, host) => {
      if (directory !== selection) return
      if (violation === 'idle') host.after.idle.workers = [123]
      if (violation === 'marker') host.after.busy!.marker!.identity = 'replaced'
      if (violation === 'affinity') host.placement.after.browser!.cpus = [0]
      if (violation === 'affinity-before') host.placement.before.browser!.cpus = [0]
      if (violation === 'build') host.browser!.revision = '@' + 'b'.repeat(40)
      if (violation === 'product-suffix') host.browser!.product = `${host.browser!.product}/extra`
      if (violation === 'early-after') host.after.at = new Date(Date.parse(host.after.at) - 3_600_000).toISOString()
      if (violation === 'late-before') host.before.at = new Date(Date.parse(host.before.at) + 3_600_000).toISOString()
      if (violation === 'malformed') host.placement.before.browser = null
    })
    assert.equal(statuses(dir)['browser-and-host-conditions'],
      ['build', 'product-suffix', 'early-after', 'late-before', 'malformed'].includes(violation) ? 'UNVERIFIABLE' : 'FAIL', violation)
  }
})

test('missing or malformed host files and legacy results cannot assert the new criteria', t => {
  const dir = output(t)
  writeResults(dir, 'formal')
  const path = join(dir, selection, prefetchHostFilename)
  rmSync(path)
  assert.equal(statuses(dir)['browser-and-host-conditions'], 'UNVERIFIABLE')
  writeFileSync(path, '{')
  assert.equal(statuses(dir)['browser-and-host-conditions'], 'UNVERIFIABLE')
  writeResults(dir, 'formal', (_, _result, samples) => {
    for (const run of samples) delete run.prefetchEvidence!.capture
  })
  rmSync(path)
  assert.deepEqual(statuses(dir), Object.fromEntries(criteria.map(id => [id, 'UNVERIFIABLE'])))
})

test('request criteria judge only the after arm, so uncaptured before-arm runs on main stay eligible', t => {
  const dir = output(t)
  writeResults(dir, 'formal', ({ arm }, _, samples) => {
    if (arm === 'before') for (const run of samples) delete run.prefetchEvidence!.capture
  })
  assert.deepEqual(statuses(dir), Object.fromEntries(criteria.map(id => [id, 'PASS'])))
  writeResults(dir, 'rehearsal', ({ arm }, _, samples) => {
    if (arm === 'before') for (const run of samples) delete run.prefetchEvidence!.capture
  })
  assert.deepEqual(check1343Rehearsal(dir), [])
})

test('rehearsal refuses a gap in any of the four evidence streams', t => {
  const dir = output(t)
  writeResults(dir, 'rehearsal', ({ directory }, _, [run]) => {
    if (directory === selection) delete run.prefetchEvidence!.capture
    if (directory === cancel) run.prefetchEvidence!.capture!.cancel = null
  })
  rmSync(join(dir, selection, prefetchHostFilename))
  const failures = check1343Rehearsal(dir)
  for (const id of criteria) assert.ok(failures.some(failure => failure.startsWith(id + ':')), id)
})
