import assert from 'node:assert/strict';
import test from 'node:test';
import { checkIdle } from './host.ts';
import { idleWaitMs, waitForWalIdle, type IdleWait } from './wal-check-host.ts';

function idleWait(checkHost: () => void, readLoad: () => number, budgetMs = idleWaitMs) {
  let time = 0;
  const results: IdleWait[] = [];
  const run = waitForWalIdle(checkHost, new AbortController().signal, budgetMs, row => results.push(row), {
    readLoad, now: () => time, pause: async ms => { time += ms; },
  });
  return {run, results};
}

test('WAL check waits before cloning until the launcher load limit is met', async () => {
  let checks = 0;
  const loads = [5, 3, 2.9];
  const {run, results} = idleWait(() => { checks++; }, () => loads[checks - 1]);
  await run;
  assert.equal(checks, 3);
  assert.deepEqual(results, [{waitedMs: 10_000, polls: 3, load15: 2.9, settled: true}]);
});

test('WAL check aborts if the host stays above the launcher limit for 20 minutes', async () => {
  const {run, results} = idleWait(() => {}, () => 3);
  await assert.rejects(run, /did not settle/);
  assert.equal(idleWaitMs, 1_200_000);
  assert.deepEqual(results, [{waitedMs: idleWaitMs, polls: 241, load15: 3, settled: false}]);
});

test('WAL check aborts on the first non-load host failure during an idle wait', async () => {
  for (const problem of ['launcher claim changed', 'other workers are running', 'other containers are running', 'wrong host conditions']) {
    let checks = 0;
    const {run, results} = idleWait(() => { if (++checks === 2) throw new Error(problem); }, () => 4);
    await assert.rejects(run, {message: problem});
    assert.deepEqual(results, [{waitedMs: 5_000, polls: 2, load15: 4, settled: false}]);
  }
  await assert.rejects(idleWait(() => {}, () => NaN).run, /unreadable host load average/);
});

test('the pre-window host check can ignore clone load and still rejects competing workers or containers', () => {
  assert.doesNotThrow(() => checkIdle(['db', 'app', 'client'], false, 5, '', 'db\napp\nclient', 2));
  assert.throws(() => checkIdle(['db', 'app', 'client'], false, 5, '3 playwright', 'db\napp\nclient', 2), /workers/);
  assert.throws(() => checkIdle(['db', 'app', 'client'], false, 5, '', 'db\napp\nclient\nother', 2), /containers/);
});
