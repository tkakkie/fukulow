import assert from 'node:assert/strict';
import { test } from 'node:test';
import { arms, bodies, rate, runOrder, rustArms, workload } from './config.ts';
import { rustComparison, rustMarkdown } from './rust-comparison.ts';
import { distribution, walPerCommit } from './summary.ts';
import type { runWindow } from './window.ts';

test('the Rust probe keeps U2 bodies and scales with B/S/R order for each body', () => {
  assert.deepEqual(runOrder(rustArms).map(({ body, arm }) => `${body}-${arm}`),
    ['original-B', 'original-S', 'original-R', 'control-B', 'control-S', 'control-R', 'short-B', 'short-S', 'short-R']);
  assert.deepEqual(runOrder(arms).map(({ body, arm }) => `${body}-${arm}`),
    ['original-B', 'original-A', 'control-B', 'control-A', 'short-B', 'short-A']);
  assert.deepEqual(workload('probe'), { seconds: 20, shortWarmup: 5, perChannel: 5000 });
  assert.deepEqual(workload('rehearsal'), { seconds: 2, shortWarmup: 1, perChannel: 25 });
  assert.deepEqual(Object.values(bodies).map(body => [Buffer.byteLength(body), [...body].length]),
    [[16000, 4000], [16000, 4000], [17, 17]]);
  assert.equal(rate, 100);
});

function summaries(): Awaited<ReturnType<typeof runWindow>>[] {
  return runOrder(rustArms).map(({ arm, body }) => {
    const seconds = 20;
    const offeredRate = body === 'short' ? 100 : null;
    const verifiedCommits = offeredRate ? 2001 : arm === 'R' ? 80 : 40;
    const termHex = arm === 'B' ? null : ['6162', '6263'];
    const statement = { query: 'INSERT INTO messages', queryid: '1', toplevel: true, calls: verifiedCommits,
      total_exec_time: 50, wal_records: 0, wal_fpi: 0, wal_bytes: '200',
      family: 'message_insert', meanExecMs: 50 / verifiedCommits, execMsPerCommit: 50 / verifiedCommits,
      walBytesPerCommit: 200 / verifiedCommits };
    const empty = distribution([]);
    return { arm, body, seconds, offeredRate, actualRate: verifiedCommits / seconds,
      bodyBytes: Buffer.byteLength(bodies[body]), bodyScalars: [...bodies[body]].length,
      attempts: verifiedCommits, verifiedCommits, httpMs: distribution(Array.from({ length: 100 }, (_, n) => 100 - n)),
      appPhasesMs: { channel_wait: distribution([1, 2, 3]), ...(arm === 'R' && { preparation_wait: distribution([0.5]) }) },
      terms: { total: (termHex?.length ?? 0) * verifiedCommits, perCommit: distribution([termHex?.length ?? 0]) }, termHex,
      runWal: { lsnBytes: 800, lsnBytesPerVerifiedCommit: walPerCommit(800, verifiedCommits),
        checkpointsInside: 0, autovacuumInside: [], pgStatWal: { records: 0, fpi: 0, bytes: 0 },
        relationBytesDelta: 0, autovacuumAllTables: 0, statsReset: false, maintenanceClean: true },
      statements: [statement, { ...statement, queryid: '2', wal_bytes: '100', walBytesPerCommit: 100 / verifiedCommits },
        { ...statement, queryid: '3', toplevel: false, family: 'nested', wal_bytes: '50', walBytesPerCommit: 50 / verifiedCommits }],
      sampledTriggerMs: { insertExecutorMs: empty, messagesCreatedMs: empty, messagesCountsInsertedMs: empty } };
  });
}

test('comparison reports nearest-rank phase and HTTP tails, verified rates, term bytes and WAL', () => {
  const result = rustComparison(summaries());
  assert.equal(result.validity, 'VALID');
  const { B, S, R } = result.bodies[0].arms;
  assert.deepEqual([R.httpMs.p50, R.httpMs.p95, R.httpMs.p99], [50, 95, 99]);
  assert.equal(R.phasesMs.preparation_wait?.p99, 0.5);
  assert.equal(S.phasesMs.preparation_wait, null);
  assert.equal(B.phasesMs.term_insert, null);
  assert.equal(R.verifiedSerialSendsPerSecond, 4);
  assert.equal(S.verifiedSerialSendsPerSecond, 2);
  assert.equal(R.acceptedPerSecond, null);
  assert.equal(result.bodies[2].arms.R.verifiedSerialSendsPerSecond, null);
  assert.equal(result.bodies[2].arms.R.acceptedPerSecond, 2001 / 20);
  assert.equal(result.bodies[2].arms.R.offeredPerSecond, 100);
  assert.deepEqual(result.bodies[0].matchingTermHex, ['6162', '6263']);
  assert.equal(R.termsPerVerifiedCommit.p99, 2);
  assert.deepEqual(R.statementWalBytes, { message_insert: 300, nested: 50 });
  assert.equal(R.walBytesPerVerifiedCommit, 10);
  assert.match(rustMarkdown(result), /DIAGNOSTIC[\s\S]*P2 short[\s\S]*Accepted sends\/s[\s\S]*Statement WAL/);
});

test('comparison rejects missing or reordered windows and unequal term bytes on every body', () => {
  const windows = summaries();
  assert.throws(() => rustComparison(windows.slice(1)), /Missing/);
  assert.throws(() => rustComparison(windows.toReversed()), /out-of-order/);
  assert.throws(() => rustComparison([...windows.slice(0, -1), windows[0]]), /duplicated/);
  for (const index of [2, 5, 8]) {
    const different = { ...windows[index], termHex: ['6162', '6264'] };
    assert.throws(() => rustComparison(windows.with(index, different)), /differ byte-for-byte/);
  }
  const invalid = rustMarkdown({ validity: 'INVALID', reason: 'mismatch' });
  assert.match(invalid, /Validity \*\*INVALID\*\*[\s\S]*mismatch/);
  assert.doesNotMatch(invalid, /\| Metric/);
});
