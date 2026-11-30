import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkClient, parseClient } from './client.ts';
import { checkFixture, sampleAfterSetup } from './window.ts';

test('a failed setup, warmup or baseline stops before the measurement client starts', async () => {
  const stages = ['setup', 'warmup', 'baseline'];
  for (const failure of stages) {
    const visited: string[] = [];
    const step = (stage: string) => {
      visited.push(stage);
      if (stage === failure) throw new Error(stage);
    };
    await assert.rejects(() => sampleAfterSetup(async () => step('setup'), async () => step('warmup'),
      () => step('baseline'), async () => assert.fail('measurement client started')), new RegExp(failure));
    assert.deepEqual(visited, stages.slice(0, stages.indexOf(failure) + 1));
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
