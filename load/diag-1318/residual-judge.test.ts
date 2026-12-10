import assert from 'node:assert/strict';
import test from 'node:test';
import type { Bin, Cause } from './residual-bins.ts';
import { match, residualReport } from './residual-judge.ts';
import { residualOrder } from './residual-plan.ts';

function bin(age: number, timeouts: number, cause?: Cause, extra: Partial<Bin> = {}): Bin {
  const exposed = {io: false, vacuum: false, checkpoint: false, queueing: false, cpu: false};
  if (cause) exposed[cause] = true;
  return {age, timeouts, issued: 2000, awaitMs: 5, ioPsi: 5, queue: 1, exposed,
    signature: {io: true, vacuum: true, checkpoint: true, queueing: true, cpu: true}, ...extra};
}

function cells(exposed: Bin[], control: Bin[]) {
  return residualOrder.map((maxWalSizeGB, i) => ({maxWalSizeGB, directory: `cell-${i + 1}`,
    bins: maxWalSizeGB === 1 ? [bin(0, 100)] : [1, 2].includes(i) ? exposed : control}));
}

test('two independently exposed 16 GB repeats at exactly 3x support a cause', () => {
  const input = cells([bin(0, 15, 'io'), bin(10_000, 15, 'io')], [bin(0, 5), bin(10_000, 5)]);
  const report = residualReport(input);
  assert.equal(report.verdicts.io.verdict, 'supported');
  assert.deepEqual(report.verdicts.io.repeats.map(r => r.support), [true, true, false, false]);
  assert.equal(report.verdicts.queueing.verdict, 'unresolved');
  assert.equal(report.evidence, false);
  input[2].bins = [bin(0, 5), bin(10_000, 5)];
  assert.equal(residualReport(input).verdicts.io.verdict, 'unresolved');
});

test('zero control timeouts still require minimum counts and a preceding signature', () => {
  const control = [bin(0, 0), bin(10_000, 0)];
  assert.equal(residualReport(cells([bin(0, 3, 'cpu'), bin(10_000, 6, 'cpu')], control)).verdicts.cpu.verdict, 'unresolved');
  const exposed = [bin(0, 5, 'cpu'), bin(10_000, 5, 'cpu')];
  exposed.forEach(row => { row.signature.cpu = false; });
  assert.equal(residualReport(cells(exposed, control)).verdicts.cpu.verdict, 'unresolved');
  exposed[0].signature.cpu = true;
  assert.equal(residualReport(cells(exposed, control)).verdicts.cpu.verdict, 'supported');
});

test('below 3x with enough matched timeouts in two repeats is not supported', () => {
  const report = residualReport(cells([bin(0, 14, 'io'), bin(10_000, 15, 'io')], [bin(0, 5), bin(10_000, 5)]));
  assert.equal(report.verdicts.io.verdict, 'not supported');
  assert.equal(report.result, 'unresolved');
});

test('control timeouts do not make a repeat evaluable', () => {
  const report = residualReport(cells([bin(0, 4, 'io'), bin(10_000, 5, 'io')], [bin(0, 1), bin(10_000, 0)]));
  assert.equal(report.verdicts.io.repeats.filter(r => r.enough).length, 0);
  assert.equal(report.verdicts.io.verdict, 'unresolved');
});

test('two evaluable queueing repeats below 3x stay unresolved', () => {
  const report = residualReport(cells([bin(0, 14, 'queueing'), bin(10_000, 15, 'queueing')], [bin(0, 5), bin(10_000, 5)]));
  const queueing = report.verdicts.queueing;
  assert.equal(queueing.repeats.filter(r => r.enough).length, 2);
  assert.equal(queueing.repeats.some(r => r.rate), false);
  assert.equal(queueing.verdict, 'unresolved');
});

test('coinciding exposures and unmatched vacuum pressure remain unresolved', () => {
  const together = [bin(0, 30, 'io'), bin(10_000, 30, 'io')];
  together.forEach(b => { b.exposed.vacuum = true; });
  const control = [bin(0, 5), bin(10_000, 5)];
  const report = residualReport(cells(together, control));
  assert.equal(report.verdicts.io.verdict, 'unresolved');
  assert.equal(report.verdicts.vacuum.verdict, 'unresolved');
  const vm = [bin(0, 30, 'vacuum', {awaitMs: 10}), bin(10_000, 30, 'vacuum', {awaitMs: 10})];
  assert.equal(residualReport(cells(vm, control)).verdicts.vacuum.verdict, 'unresolved');
});

test('matching prefers nearest age, then cell order, and uses each control once per repeat', () => {
  const input = cells([bin(0, 20, 'io'), bin(10_000, 20, 'io'), bin(20_000, 20, 'io')], [bin(0, 5)]);
  input[4].directory = 'z-first-control';
  input[7].directory = 'a-last-control';
  const pairs = match(input[1], input, 'io');
  assert.deepEqual(pairs.map(p => [p.exposed.age, p.control.age, p.controlCell]), [[0, 0, 'z-first-control'], [10_000, 0, 'a-last-control']]);
});

test('write and sync cannot be pooled across repeats to support checkpoint attribution', () => {
  const exposure = (phase: 'write' | 'sync') => [bin(0, 15), bin(10_000, 15)]
    .map(row => ({...row, exposed: {...row.exposed, checkpoint: phase}}));
  const input = cells(exposure('write'), [bin(0, 5), bin(10_000, 5)]);
  input[2].bins = exposure('sync');
  assert.equal(residualReport(input).verdicts.checkpoint.verdict, 'unresolved');
  input[2].bins = exposure('write');
  assert.equal(residualReport(input).verdicts.checkpoint.verdict, 'supported');
});

test('checkpoint is not supported only when both phases are not supported', () => {
  const exposed = (phase: 'write' | 'sync', ages: number[]) => ages.map(age => {
    const row = bin(age, 10);
    return {...row, exposed: {...row.exposed, checkpoint: phase}};
  });
  const write = exposed('write', [0, 10_000]), sync = exposed('sync', [20_000, 30_000]);
  const controls = [0, 10_000, 20_000, 30_000].map(age => bin(age, 5));
  const verdicts = (bins: Bin[]) => {
    const checkpoint = residualReport(cells(bins, controls)).verdicts.checkpoint;
    return [checkpoint.write.verdict, checkpoint.sync.verdict, checkpoint.verdict];
  };
  assert.deepEqual(verdicts(write), ['not supported', 'unresolved', 'unresolved']);
  assert.deepEqual(verdicts(sync), ['unresolved', 'not supported', 'unresolved']);
  assert.deepEqual(verdicts([...write, ...sync]), ['not supported', 'not supported', 'not supported']);
});
