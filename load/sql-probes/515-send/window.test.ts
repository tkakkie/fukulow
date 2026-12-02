import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkClient, parseClient, type ClientResult } from './client.ts';
import { checkFixture, sampleAfterSetup } from './window.ts';

test('a failed setup, warmup or baseline stops before the measurement client starts', async () => {
  const stages = ['setup', 'warmup', 'baseline'];
  for (const failure of stages) {
    const visited: string[] = [];
    const step = (stage: string) => {
      visited.push(stage);
      if (stage === failure) throw new Error(stage);
    };
    await assert.rejects(() => sampleAfterSetup(async () => step('setup'), async () => { step('warmup'); return 0; },
      () => step('baseline'), async () => assert.fail('measurement client started')), new RegExp(failure));
    assert.deepEqual(visited, stages.slice(0, stages.indexOf(failure) + 1));
  }
});

test('the baseline receives the accepted warmup count and out-of-range warmups block sampling', async () => {
  const expected = 21;
  const sample = (iterations: number, before: (warmupCount: number) => number) => {
    const attempts = Array.from({ length: iterations }, (_, iteration) => {
      const key = `12345678-1234-1234-1234-${String(iteration).padStart(12, '0')}`;
      return { iteration, key, status: 201, elapsedMs: 1, startedMs: iteration, id: key, responseKey: key };
    });
    const warmup: ClientResult = { iterations, attempts, dropped: 0 };
    return sampleAfterSetup(async () => {}, async () => {
      checkClient(warmup, expected);
      return warmup.iterations;
    }, before, async () => ({ iterations: 1, attempts: attempts.slice(0, 1), dropped: 0 }));
  };
  for (const count of [20, 22]) {
    const { baseline, client } = await sample(count, warmupCount => warmupCount);
    assert.equal(baseline, count);
    assert.equal(client.iterations, 1);
  }
  for (const count of [19, 23]) {
    await assert.rejects(() => sample(count, () => assert.fail('baseline captured after invalid warmup')), /counts differ/);
  }
});

test('fixture setup requires a checksum and matches actual settings across arms', () => {
  const baseline = { checksum: '0'.repeat(32), settings: { maxWalSize: 8192 } };
  assert.doesNotThrow(() => checkFixture(undefined, baseline));
  assert.doesNotThrow(() => checkFixture(baseline, { ...baseline }));
  assert.throws(() => checkFixture(undefined, { ...baseline, checksum: '' }), /checksum missing/);
  assert.throws(() => checkFixture(baseline, { ...baseline, checksum: '1'.repeat(32) }), /fixtures or applied settings differ/i);
  assert.throws(() => checkFixture(baseline, { ...baseline, settings: { maxWalSize: 1024 } }), /fixtures or applied settings differ/i);
});

test('missing, dropped or rejected warmup work stops even if k6 exits zero', () => {
  assert.throws(() => parseClient('', ''), /Missing/);
  const key = '12345678-1234-1234-1234-123456789012';
  const result = parseClient('DIAGNOSTIC_515_SEND_CLIENT {"iterations":1,"dropped":0}\n',
    `DIAGNOSTIC_515_SEND_ATTEMPT ${JSON.stringify({ iteration: 0, key, status: 201, elapsedMs: 1,
      startedMs: 1, id: key, responseKey: key })}\n`);
  assert.doesNotThrow(() => checkClient(result, 1));
  assert.throws(() => checkClient(result, 2), /counts differ/);
  assert.throws(() => checkClient({ ...result, dropped: 1 }, 1), /counts differ/);
  result.attempts[0].status = 503;
  assert.throws(() => checkClient(result, 1), /1 k6 sends failed/);
});
