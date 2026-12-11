import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { sqlCap } from './c-control.ts';
import { cMatrix, pointId } from './c-fixture.ts';
import { cLimitPins, cLimits, cSessionCap } from './c-limits.ts';
import { rehearsalLabel } from './c-rehearsal.ts';
import { superviseC, type Capture } from './c-supervisor.ts';

const entry = new URL('./fixtures/bounded-worker.ts', import.meta.url);

function sandbox(t: TestContext) {
  const out = mkdtempSync(join(tmpdir(), '1330c-supervisor-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  const capture: Capture = { out, repo: out, common: out, dirty: '', pinnedNode: process.versions.node,
    revision: 'test-revision', temp: join(out, 'temp'), container: 'owned-container' };
  const read = (file: string) => readFileSync(join(out, file), 'utf8');
  return { capture, read };
}
const fakeCleanup = (events: string[]) => ({
  entry,
  async cancelBackends(name: string) {
    events.push(`cancel ${name}`);
    return { blockers: '', cancelled: '123|t', terminated: '123|t', remaining: '' };
  },
  async removeContainer(name: string) { events.push(`remove ${name}`); },
});

for (const phase of ['clone', 'seed', 'output']) {
  test(`the external cap stops synchronous ${phase} and retains incomplete artifacts`, async t => {
    const { capture, read } = sandbox(t);
    const events: string[] = [];
    assert.equal(await superviseC(capture, ['blocked', phase, '1000'], 20_000, 7000, null, fakeCleanup(events)), 1);
    const manifest = JSON.parse(read('manifest.json'));
    assert.equal(manifest.outcome, 'cap-hit');
    assert.equal(manifest.evaluation.status, 'INVALID');
    assert.match(manifest.evaluation.reason, /wall-clock cap/);
    assert.equal(manifest.disposition, 'withheld');
    assert.equal(manifest.limit, 'timed arm');
    assert.equal(manifest.complete, false);
    assert.deepEqual(manifest.location, { phase, point: 'point-25', repeat: 0, arm: 'eager' });
    assert.equal(manifest.limitsSha256, cLimitPins.limitsSha256);
    assert.equal(manifest.cleanup.verified, true, manifest.cleanup.error);
    if (phase === 'output') assert.match(manifest.validFailure.error, /structural failure/);
    assert.equal(JSON.parse(read('results.json')).complete, false);
    assert.deepEqual(events, ['cancel owned-container', 'remove owned-container']);
    assert.throws(() => process.kill(Number(read('worker-pid')), 0), { code: 'ESRCH' });
    if (phase === 'seed') assert.throws(() => process.kill(Number(read('command-pid')), 0), { code: 'ESRCH' });
    assert.equal(existsSync(capture.temp), false);
  });
}

test('signal cancellation follows the cap path and leaves the reserved cleanup available', { timeout: 10_000 }, async t => {
  const { capture, read } = sandbox(t);
  const events: string[] = [];
  const run = superviseC(capture, ['blocked', 'output', '10000'], 20_000, 7000, null, fakeCleanup(events));
  while (!existsSync(join(capture.out, 'results.json'))) await delay(10);
  process.kill(process.pid, 'SIGTERM');
  assert.equal(await run, 1);
  const state = JSON.parse(read('manifest.json'));
  assert.equal(state.outcome, 'cap-hit');
  assert.equal(state.limit, 'cancel');
  assert.match(state.error, /SIGTERM/);
  assert.equal(state.cleanup.verified, true, state.cleanup.error);
});

test('the session ceiling binds even with a larger arm allowance', async t => {
  const { capture, read } = sandbox(t);
  const events: string[] = [];
  const started = performance.now() - 3000;
  assert.equal(await superviseC({ ...capture, label: rehearsalLabel },
    ['blocked', 'clone', '10000'], 11000, 7000, null, fakeCleanup(events), started), 1);
  const manifest = JSON.parse(read('manifest.json'));
  assert.equal(manifest.label, rehearsalLabel);
  assert.equal(manifest.limit, 'session (cleanup reserve excluded)');
  assert.equal(manifest.complete, false);
  assert.equal(manifest.evaluation.status, 'INVALID');
  assert.deepEqual(manifest.location, { phase: 'clone', point: 'point-25', arm: 'eager', repeat: 0 });
  assert.ok(manifest.elapsedMs >= 4000);
  assert.equal(manifest.sqlstate, null);
  assert.equal(manifest.cleanup.verified, true, manifest.cleanup.error);
  assert.deepEqual(events, ['cancel owned-container', 'remove owned-container']);
  assert.equal(JSON.parse(read('results.json')).complete, false);
});

test('a long Look 4 ceiling arms within the Node timer limit before and after shorter windows', async t => {
  const { capture } = sandbox(t);
  const points = cMatrix(false);
  const selected = [20, 24, 25, 26].map(index => pointId(points[index]));
  const sessionMs = cSessionCap(false, points, selected, 4);
  const maxDelay = 2 ** 31 - 1;
  assert.ok(sessionMs - cLimits.session.cleanup > maxDelay);
  const delays: number[] = [];
  const schedule = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (callback: () => void, ms: number) => {
    delays.push(ms);
    // Keep the real timer safe while recording the delay requested by the supervisor.
    return schedule(callback, Math.min(ms, maxDelay));
  });
  assert.equal(await superviseC(capture, ['rendezvous', 'sender', '3000'], sessionMs,
    cLimits.session.cleanup, null, fakeCleanup([])), 0);
  assert.equal(delays[0], maxDelay);
  assert.ok(delays.some(ms => ms < maxDelay));
  assert.equal(delays.at(-1), maxDelay);
  assert.ok(delays.every(ms => ms <= maxDelay));
});

test('SQL timeout is classified by SQLSTATE and preserves the context', async t => {
  const { capture, read } = sandbox(t);
  assert.equal(sqlCap('ERROR:  57014: canceling statement due to statement timeout'), '57014');
  assert.equal(sqlCap('ERROR:  55P03: could not obtain lock on row in relation "probe"'), undefined);
  assert.equal(await superviseC(capture, ['sql', 'initializer-access', '10000'], 20_000, 7000, null, fakeCleanup([])), 1);
  const failure = JSON.parse(read('failure.json'));
  assert.equal(failure.outcome, 'cap-hit');
  assert.equal(failure.limit, 'SQL');
  assert.equal(failure.sqlstate, '55P03');
  assert.equal(failure.location.phase, 'initializer-access');
  assert.deepEqual(failure.lastLockEvidence.activity, ['blocker']);
  assert.deepEqual(failure.lastPlanEvidence.plan, ['last plan']);
});

for (const [mode, status, reason] of [
  ['valid-fail', 'FAIL', 'GC lock bracket exceeds limit'],
  ['invalid', 'INVALID', 'partial writer samples'],
  ['not-evaluated', 'NOT EVALUATED', 'A/A readiness failed'],
] as const) {
  test(`supervisor persists ${status} with its reason and an incomplete manifest`, async t => {
    const { capture, read } = sandbox(t);
    assert.equal(await superviseC(capture, [mode, 'writer', '3000'], 20_000, 7000, null, fakeCleanup([])), 1);
    const report = JSON.parse(read('manifest.json'));
    assert.equal(report.complete, false);
    assert.equal(report.evaluation.status, status);
    assert.ok(report.evaluation.reason.includes(reason));
  });
}

test('cleanup that cannot be verified leaves an INVALID manifest after completed collection', async t => {
  const { capture, read } = sandbox(t);
  const cleanup = { ...fakeCleanup([]), async removeContainer() { throw new Error('container still present'); } };
  assert.equal(await superviseC(capture, ['rendezvous', 'sender', '3000'], 20_000, 7000, null, cleanup), 1);
  const report = JSON.parse(read('manifest.json'));
  assert.equal(report.complete, false);
  assert.match(report.evaluation.reason, /container still present/);
  assert.equal(report.evaluation.status, 'INVALID');
});

test('a worker completion IPC cannot promote missing output to complete', async t => {
  const { capture, read } = sandbox(t);
  assert.equal(await superviseC(capture, ['missing-output', 'writer', '3000'], 20_000, 7000, null, fakeCleanup([])), 1);
  const report = JSON.parse(read('manifest.json'));
  assert.equal(report.complete, false);
  assert.equal(report.location.phase, 'finalize-output');
  assert.equal(report.evaluation.status, 'INVALID');
  assert.match(report.evaluation.reason, /cannot finalize results/);
});

for (const [mode, childEntry, exit] of [
  ['collector-exit', new URL('./fixtures/failed-c-worker.ts', import.meta.url), 1],
  ['failed-report', entry, 0],
] as const) {
  test(`a nonzero collection status leaves the run incomplete (${mode})`, async t => {
    const { capture, read } = sandbox(t);
    const events: string[] = [];
    assert.equal(await superviseC(capture, [mode, 'writer', '3000'], 20_000, 7000, null,
      { ...fakeCleanup(events), entry: childEntry }), 1);
    const report = JSON.parse(read('manifest.json'));
    assert.equal(report.complete, false);
    assert.equal(report.error, `capture worker exited with status ${exit} (reported 1)`);
    assert.equal(JSON.parse(read('results.json')).complete, false);
    assert.deepEqual(events, ['cancel owned-container', 'remove owned-container']);
  });
}

test('a completed rendezvous leaves the measured wait within the arm cap', async t => {
  const { capture, read } = sandbox(t);
  const events: string[] = [];
  assert.equal(await superviseC(capture, ['rendezvous', 'sender', '3000'], 20_000, 7000, null, fakeCleanup(events)), 0);
  assert.equal(JSON.parse(read('manifest.json')).complete, true);
  assert.equal(JSON.parse(read('results.json')).complete, true);
  assert.deepEqual(events, ['remove owned-container']);
});
