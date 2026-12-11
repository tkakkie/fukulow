import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test, { type TestContext } from 'node:test';
import { sqlCap } from './c-control.ts';
import { cLimitPins } from './c-limits.ts';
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
  assert.equal(await superviseC(capture, ['blocked', 'clone', '10000'], 8000, 7000, null, fakeCleanup([])), 1);
  assert.equal(JSON.parse(read('manifest.json')).limit, 'session (cleanup reserve excluded)');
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
});

test('a completed rendezvous leaves the measured wait within the arm cap', async t => {
  const { capture, read } = sandbox(t);
  const events: string[] = [];
  assert.equal(await superviseC(capture, ['rendezvous', 'sender', '3000'], 20_000, 7000, null, fakeCleanup(events)), 0);
  assert.equal(JSON.parse(read('manifest.json')).complete, true);
  assert.equal(JSON.parse(read('results.json')).complete, true);
  assert.deepEqual(events, ['remove owned-container']);
});
