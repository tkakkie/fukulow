import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { prepareWalArm, walOptions, walOrder } from './wal/wal-options.ts';

test('the default WAL plan executes no index operation', () => {
  const options = walOptions({ 'wal-breakdown': true });
  assert.equal(options.rebuildFixture, undefined);
  const windows = walOrder(options.withoutMaintenance);
  assert.deepEqual(windows.map(window => window.id), ['original-R', 'control-R', 'short-R']);
  for (const row of windows) prepareWalArm(() => assert.fail('DDL in default R arm'), row.withoutMaintenance);
});

test('the explicit opt-in selects one disposable drop per body and requires W1 inputs', () => {
  assert.throws(() => walOptions({ 'without-maintenance': true }), /--wal-breakdown/);
  assert.throws(() => walOptions({ 'wal-breakdown': true, 'without-maintenance': true }), /--w1-fixture/);
  assert.throws(() => walOptions({ 'wal-breakdown': true, 'w1-fixture': 'w1' }), /--without-maintenance/);
  assert.throws(() => walOptions({ 'rebuild-index': 'd3r.dump' }), /--wal-breakdown/);
  const options = walOptions({ 'wal-breakdown': true, 'without-maintenance': true, 'w1-fixture': 'w1', 'rebuild-index': 'd3r.dump' });
  assert.equal(options.rebuildFixture, 'd3r.dump');
  const commands: string[] = [];
  for (const row of walOrder(options.withoutMaintenance))
    prepareWalArm(sql => { commands.push(sql); return ''; }, row.withoutMaintenance);
  assert.deepEqual(commands, Array(3).fill('DROP INDEX public.message_search_terms_maintenance;'));
});

test('CLI dry-run reports DIAGNOSTIC output with no restore or load execution', () => {
  const entry = fileURLToPath(new URL('../sql-probes/515-send/run.ts', import.meta.url));
  const dry = (...flags: string[]) => JSON.parse(execFileSync(process.execPath, [entry, '--wal-breakdown', '--dry-run', ...flags],
    { encoding: 'utf8', timeout: 3000 }));
  const base = dry();
  assert.equal(base.classification, 'DIAGNOSTIC');
  assert.equal(base.evidence, false);
  assert.equal(base.order.length, 3);
  assert.equal(base.w1Check, false);
  assert.equal(base.rebuildIndex, false);
  const paired = dry('--without-maintenance', '--w1-fixture', 'missing-w1', '--rebuild-index', 'missing-fixture.dump');
  assert.equal(paired.classification, 'DIAGNOSTIC');
  assert.deepEqual(paired.order.map(({ id }: { id: string }) => id), [
    'original-R', 'original-R-without-maintenance',
    'control-R-without-maintenance', 'control-R',
    'short-R', 'short-R-without-maintenance',
  ]);
  assert.equal(paired.w1Check, true);
  assert.equal(paired.rebuildIndex, true);
});
