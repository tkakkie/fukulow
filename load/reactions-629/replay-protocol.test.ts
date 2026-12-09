import assert from 'node:assert/strict';
import test from 'node:test';
import { collectProtocolBatches } from './replay-protocol.ts';
import type { SerialPage } from './replay-traffic.ts';

const pages = [() => assert.fail('capture stub must not run traffic')];
const steps = (parse: number) => ({ parse, bind: 1, execute: 1, simple: 0 });

test('a failed batch keeps earlier and later counts and their original request offsets', async () => {
  const result = await collectProtocolBatches(3, async capture => {
    for (let i = 0; i < 3; i++) await capture(pages);
  }, async batch => {
    batch.requests = 1;
    if (batch.firstRequest === 1) throw new Error('Missing or unparseable per-request protocol evidence');
    batch.counts = [steps(batch.firstRequest)];
  });
  assert.equal(result.requests, 3);
  assert.equal(result.counts, null);
  assert.deepEqual(result.batches.map(({ firstRequest, requests, counts, reason }) => ({ firstRequest, requests, counts, reason })), [
    { firstRequest: 0, requests: 1, counts: [steps(0)], reason: undefined },
    { firstRequest: 1, requests: 1, counts: null, reason: 'Missing or unparseable per-request protocol evidence' },
    { firstRequest: 2, requests: 1, counts: [steps(2)], reason: undefined },
  ]);
});

test('an incomplete request records its batch and stops reuse of the traffic', async () => {
  const result = await collectProtocolBatches(2, async capture => {
    await capture(pages);
    assert.fail('continued after an incomplete request');
  }, async () => { throw new Error('Incomplete protocol evidence request'); });
  assert.equal(result.batches.length, 1);
  assert.equal(result.batches[0].reason, 'Incomplete protocol evidence request');
  assert.equal(result.counts, null);
});

test('only complete, validated batches supply counts to the exact-equality gate', async () => {
  const visit = async (capture: (batch: readonly SerialPage[]) => Promise<void>) => {
    await capture(pages);
    await capture(pages);
  };
  const valid = await collectProtocolBatches(2, visit, async batch => {
    batch.requests = 1;
    batch.counts = [steps(batch.firstRequest)];
  });
  assert.deepEqual(valid.counts, [steps(0), steps(1)]);

  const overrun = await collectProtocolBatches(2, visit, async batch => {
    batch.requests = 1;
    batch.counts = [steps(batch.firstRequest)];
    if (batch.firstRequest === 1) throw new Error('Session window overrun');
  });
  assert.deepEqual(overrun.batches[1].counts, [steps(1)]);
  assert.equal(overrun.counts, null);

  const emptyFailure = await collectProtocolBatches(2, visit, async batch => {
    batch.requests = 1;
    batch.counts = [steps(batch.firstRequest)];
    if (batch.firstRequest === 1) throw new Error('');
  });
  assert.equal(emptyFailure.requests, 2);
  assert.equal(emptyFailure.batches[1].reason, 'Protocol evidence capture failed');
  assert.equal(emptyFailure.counts, null);

  const missing = await collectProtocolBatches(2, visit, async batch => {
    batch.requests = 1;
    if (batch.firstRequest === 0) batch.counts = [steps(0)];
  });
  assert.equal(missing.counts, null);
});
