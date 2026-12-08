import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { schedule, seconds } from './plan.ts';
import { preflightInput, sessionInput } from './session.ts';
import { order, planned, walReport } from './wal-check-report.ts';

test('a resumed session is hash-bound to the same inputs and its scheduled prefix', () => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-test-'));
  try {
    const binding = {revision: 'commit', image: 'image', fixture: 'fixture', stageS: 'stageS'};
    const windows = schedule().slice(0, 6).map(window => ({...window, accepted: window.rate * seconds[window.rate],
      acceptedInWindow: window.rate * seconds[window.rate],
      dropped: 0, p50: 1, p95: 1, p99: 1, rowsPerSend: 297, wal: 100, amortizedWal: 120, closingWal: 500, io: 50,
      cpu: 0.0001, duty: 0.2, tail: 18_000, indexScans: [0]}));
    const path = join(dir, 'windows.json');
    const raw = JSON.stringify({binding, windows});
    writeFileSync(path, raw);
    const hash = createHash('sha256').update(raw).digest('hex');
    assert.deepEqual(sessionInput(path, hash, binding), windows);
    assert.throws(() => sessionInput(path, hash, {...binding, fixture: 'changed'}), /inputs differ/);
    assert.throws(() => sessionInput(path, 'wrong hash', binding), /hash mismatch/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});

test('a completed WAL diagnostic cannot be loaded as a Stage W receipt or windows', t => {
  const dir = mkdtempSync(join(tmpdir(), 'wal-check-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const report = walReport(order.map(maxWalSizeGB => ({
    maxWalSizeGB, traffic: {planned, accepted: 18_624}, window: {requested: 88, fpi: 8_000_000, messages: 30_000},
  })));
  const raw = JSON.stringify(report);
  const binding = {revision: 'commit', image: 'image', fixture: 'fixture', stageS: 'stageS', walBudget: 300_000_000_000};
  const path = join(dir, 'wal-check-report.json');
  writeFileSync(path, raw);
  writeFileSync(join(dir, 'status.json'), JSON.stringify({label: report.label, status: 'completed'}));
  assert.throws(() => preflightInput(path, binding), /completed preflight/);
  assert.throws(() => sessionInput(path, createHash('sha256').update(raw).digest('hex'), binding), /inputs differ/);
});

test('the completed preflight receipt binds the same artifact without importing timing or window rows', async () => {
  const {preflightPlan} = await import('./plan.ts');
  const {preflightInput} = await import('./session.ts');
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-preflight-'));
  try {
    const binding = {revision: 'commit', image: 'image', fixture: 'fixture', stageS: 'stageS', walBudget: 2_000_000_000};
    const path = join(dir, 'preflight.json');
    const receipt = {binding, preflight: preflightPlan};
    const raw = JSON.stringify(receipt);
    writeFileSync(path, raw);
    const status = join(dir, 'status.json');
    assert.throws(() => preflightInput(path, binding), /completed preflight/);
    writeFileSync(status, JSON.stringify({label: 'NOT EVIDENCE', status: 'INVALID'}));
    assert.throws(() => preflightInput(path, binding), /completed preflight/);
    const completed = {label: 'NOT EVIDENCE', status: 'timed preflight completed'};
    writeFileSync(status, JSON.stringify({...completed, receiptSha256: '0'.repeat(64)}));
    assert.throws(() => preflightInput(path, binding), /completed preflight/);
    writeFileSync(status, JSON.stringify({...completed, receiptSha256: createHash('sha256').update(raw).digest('hex')}));
    assert.equal(preflightInput(path, binding), undefined);
    assert.throws(() => preflightInput(path, {...binding, fixture: 'other'}), /completed preflight/);
    assert.throws(() => preflightInput(path, {...binding, walBudget: binding.walBudget + 1}), /completed preflight/);
    writeFileSync(path, JSON.stringify({...receipt, preflight: {...preflightPlan, windows: preflightPlan.windows.slice(1)}}));
    assert.throws(() => preflightInput(path, binding), /completed preflight/);
    writeFileSync(path, JSON.stringify({...receipt, windows: [{p99: 100}]}));
    assert.throws(() => preflightInput(path, binding), /completed preflight/);
  } finally { rmSync(dir, {recursive: true, force: true}); }
});
