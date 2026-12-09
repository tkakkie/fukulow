import assert from 'node:assert/strict';
import test from 'node:test';
import { collectRefillEvidence } from './refill-evidence.ts';
import type { refillProbe } from './refill-probe.ts';

type Probe = ReturnType<ReturnType<typeof refillProbe>['probe']>;
const positions = [11, 12].map(seq => ({ seq, kind: 'create' as const, hydrated: true, bytes: 0 }));
const probe: Probe = {
  channel: 'channel', sha256: 'a'.repeat(64), positions,
  outcome: { surface: 'shared-refill', transportError: false, afterSeq: 10, positions,
    requested: 50, throughSeq: 12, sqlSucceeded: true },
};
const pgbench = { log: '0 1 7000 0 1 1\n0 2 375 0 1 2\n0 3 500 0 1 3', exitCode: 0, stdout: '', stderr: '' };

test('an incomplete untimed refill pass is INVALID before timing', async () => {
  for (const outcome of [
    { ...probe.outcome, positions: positions.slice(1) },
    { ...probe.outcome, positions: [{ ...positions[0], hydrated: false }, positions[1]] },
    { ...probe.outcome, sqlSucceeded: false },
  ]) {
    const evidence = new Map();
    const result = await collectRefillEvidence({ probe: () => ({ ...probe, outcome }) },
      async () => assert.fail('started timing with an incomplete probe'), 2, (name, value) => evidence.set(name, value));
    assert.deepEqual(result.requests, { status: 'INVALID', incomplete: [0] });
    assert.deepEqual(evidence.get('refill-validation-probe'), { ...probe, outcome, requests: result.requests });
  }
});

test('any failed timed refill iteration is INVALID and its failure output is retained', async () => {
  for (const failed of [
    ...['failed', 'serialization', 'deadlock'].map(failure => ({ ...pgbench, log: pgbench.log.replace('375', failure) })),
    { ...pgbench, log: pgbench.log.replace('7000', 'failed') },
    { ...pgbench, log: '0 1 375 0 1 2', exitCode: 2, stderr: 'client 0 aborted: SQL error' },
    { ...pgbench, log: '0 1 375 0 1 2' },
  ]) {
    const evidence = new Map();
    const result = await collectRefillEvidence({ probe: () => probe }, async () => failed, 2,
      (name, value) => evidence.set(name, value));
    assert.equal(result.requests.status, 'INVALID');
    assert.deepEqual(evidence.get('pgbench'), failed);
  }
});

test('a complete untimed refill pass and clean timed iterations are accepted', async () => {
  const evidence = new Map();
  let probes = 0;
  const result = await collectRefillEvidence({ probe: () => { probes++; return probe; } }, async () => {
    assert.equal(evidence.get('refill-validation-probe').sha256, probe.sha256);
    return pgbench;
  }, 2, (name, value) => evidence.set(name, value));
  assert.equal(probes, 1);
  assert.deepEqual(result, { requests: { status: 'PASS', incomplete: [] }, samples: [{ ms: 0.375 }, { ms: 0.5 }] });
});
