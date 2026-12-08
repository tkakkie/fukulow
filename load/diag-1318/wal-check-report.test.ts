import assert from 'node:assert/strict';
import test from 'node:test';
import { order, planned, walPlan, walReport } from './wal-check-report.ts';

function cells(accepted = [30_000, 50_000, 49_999, 40_000]) {
  return order.map((maxWalSizeGB, i) => ({
    maxWalSizeGB, traffic: {planned, accepted: accepted[i]},
    window: maxWalSizeGB === 1 ? {requested: 40, fpi: 600, messages: 100} : {requested: 10, fpi: 150, messages: 50},
  }));
}

test('WAL check plan pins the four D0 cells and their exact planned count', () => {
  assert.deepEqual(walPlan, {label: 'DIAGNOSTIC / NOT EVIDENCE', evidence: false, arm: 'D0', rate: 250,
    duration: 300, maxWalSizeGB: [1, 16, 16, 1], planned: 75_000});
});

test('either A reaching exactly 99% makes the reading inconclusive before looking at B', () => {
  for (const accepted of [[74_250, 75_000, 75_000, 30_000], [30_000, 75_000, 75_000, 74_250]]) {
    assert.equal(walReport(cells(accepted)).reading, 'Inconclusive');
  }
  assert.equal(walReport(cells([74_249, 75_000, 75_000, 74_249])).reading, 'Cause, and 16 GB is enough');
});

test('requested checkpoints and FPIs per insert must both meet the exact pooled cuts', () => {
  const rows = cells([20_000, 74_250, 74_250, 20_000]);
  rows[1].window = {requested: 20, fpi: 290, messages: 50};
  rows[2].window = {requested: 0, fpi: 10, messages: 50};
  rows[0].window = {requested: 10, fpi: 60, messages: 50};
  rows[3].window = {requested: 70, fpi: 1140, messages: 150};
  const report = walReport(rows);
  assert.equal(report.reading, 'Cause, and 16 GB is enough');
  assert.deepEqual(report.pooled, {A: {requested: 80, fpiPerInsertedMessage: 6}, B: {requested: 20, fpiPerInsertedMessage: 3}});
  assert.equal(report.cells[1].acceptedShare, 0.99);
  assert.equal(report.cells[1].fpiPerInsertedMessage, 5.8);
  rows[1].window.requested++;
  assert.equal(walReport(rows).reading, 'Inconclusive');
  rows[1].window.requested--;
  rows[1].window.fpi++;
  assert.equal(walReport(rows).reading, 'Inconclusive');
});

test('both B cells need 99%, or each needs at least 1.25 times the better A', () => {
  assert.equal(walReport(cells([30_000, 74_249, 74_250, 40_000])).reading, 'A cause, but not the only one');
  assert.equal(walReport(cells([30_000, 50_000, 50_000, 40_000])).reading, 'A cause, but not the only one');
  assert.equal(walReport(cells()).reading, 'Not the main cause');
  assert.equal(walReport(cells([40_000, 49_999, 50_000, 30_000])).reading, 'Not the main cause');
});

test('zero baseline counts or no pooled insert denominator cannot establish both cuts', () => {
  for (const [indices, field] of [
    [[0, 3], 'requested'], [[0, 3], 'fpi'], [[0, 3], 'messages'], [[1, 2], 'messages'],
  ] as const) {
    const rows = cells();
    for (const i of indices) rows[i].window[field] = 0;
    assert.equal(walReport(rows).reading, 'Inconclusive');
  }
  const rows = cells();
  rows[1].window.messages = 0;
  rows[1].window.fpi = 0;
  assert.equal(walReport(rows).cells[1].fpiPerInsertedMessage, null);
});

test('WAL check rejects missing, reordered, negative, fractional and impossible inputs', () => {
  assert.throws(() => walReport(cells().slice(1)), /missing or out of order/);
  assert.throws(() => walReport([cells()[1], cells()[0], ...cells().slice(2)]), /missing or out of order/);
  assert.throws(() => walReport(cells([75_001, 0, 0, 0])), /exceed planned/);
  assert.throws(() => walReport(cells([NaN, 0, 0, 0])), /invalid accepted/);
  const rows = cells();
  rows[1].window.fpi = -1;
  assert.throws(() => walReport(rows), /invalid full-page images/);
  rows[1].window.fpi = 1;
  rows[1].window.messages = 1.5;
  assert.throws(() => walReport(rows), /invalid inserted Messages/);
  Reflect.deleteProperty(rows[1].window, 'messages');
  assert.throws(() => walReport(rows), /invalid inserted Messages/);
  rows[1].traffic.planned = 75_001;
  assert.throws(() => walReport(rows), /wrong planned Send count/);
});
