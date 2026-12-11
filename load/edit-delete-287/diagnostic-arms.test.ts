import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDiagnosticArms } from './diagnostic-arms.ts';
import { exactFullPageImages } from './diagnostics.ts';

test('a removed WAL segment reports null with the PostgreSQL reason and later diagnostic arms still run', async () => {
  const reports: object[] = [];
  const reason = 'ERROR: requested WAL segment 00000001000000000000001E has already been removed';
  let ended = 0;
  await runDiagnosticArms(1, new AbortController().signal, report => reports.push(report), async (block, _size, operation) => {
    const images = await exactFullPageImages('0/1E000000', '0/20000000', async sql => {
      assert.match(sql, /pg_get_wal_block_info\('0\/1E000000', '0\/20000000', false\)/);
      if (block === 'G2' && operation === 'edit') throw Object.assign(new Error('psql failed'), {stderr: `${reason}\n`});
      return '{"count":3,"bytes":8192}';
    });
    return {...images, complete: images.fullPageImages !== null};
  }, async () => { ended++; });
  assert.equal(ended, 4);
  assert.deepEqual(reports.slice(2), [
    {round: 1, label: 'DIAGNOSTIC', block: 'G2', operation: 'edit', fullPageImages: null, fullPageImagesReason: reason, complete: false},
    {round: 1, label: 'DIAGNOSTIC', block: 'G2', operation: 'delete', fullPageImages: {count: 3, bytes: 8192}, complete: true},
  ]);
});

test('report-only setup and cleanup failures are recorded and each arm gets cleanup', async () => {
  const reports: object[] = [];
  let ended = 0;
  await runDiagnosticArms(1, new AbortController().signal, report => reports.push(report), async (block, _size, operation) => {
    if (block === 'G1' && operation === 'edit') throw new Error('diagnostic restore failed');
    return {fullPageImages: {count: 0, bytes: 0}, complete: true};
  }, async () => { if (++ended === 1) throw new Error('sampler cleanup failed'); });
  assert.equal(ended, 4);
  assert.equal(reports.length, 4);
  assert.deepEqual(reports[0], {round: 1, label: 'DIAGNOSTIC', block: 'G1', operation: 'edit', fullPageImages: null,
    fullPageImagesReason: 'diagnostic restore failed', complete: false, error: 'diagnostic restore failed. sampler cleanup failed'});
  assert.deepEqual(reports[3], {round: 1, label: 'DIAGNOSTIC', block: 'G2', operation: 'delete',
    fullPageImages: {count: 0, bytes: 0}, complete: true});
});

test('external abort still stops the run after recording the interrupted arm', async () => {
  const reports: object[] = [];
  const stop = new AbortController();
  let ended = 0;
  await assert.rejects(runDiagnosticArms(1, stop.signal, report => reports.push(report), async () => {
    stop.abort(new Error('interrupted'));
    stop.signal.throwIfAborted();
    throw new Error('expected interruption');
  }, async () => { ended++; }), /interrupted/);
  assert.equal(ended, 1);
  assert.equal(reports.length, 1);
});
