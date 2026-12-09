import assert from 'node:assert/strict';
import test from 'node:test';
import { cgroupIo, delta, residualTail, sampleCoverage, type Sample } from './counters.ts';
import { lsnBytes, windowRows, windowWal } from './window.ts';

const sample = (at: number, wal = 0): Sample => ({target: at, at, lsn: '0/1', resets: {wal: 'first'},
  counters: {wal, messages: 10, terms: 100, autovacuum: 0, vacuum: 0}, pgIo: {read_bytes: wal, null: null},
  visibility: {pages: 80, visible: 60, frozen: 20}, catalog: {pages: 60, visible: 60, frozen: 20, tuples: 600, sinceVacuum: 0}, progress: []});

test('deltas require a readable monotone inventory and consistent reset epochs', () => {
  assert.equal(delta(sample(0, 2), sample(10, 5)).counters.wal, 3);
  assert.throws(() => delta(sample(0, 2), sample(10, 1)), /reset/);
  assert.throws(() => delta(sample(0, 2), sample(10, NaN)), /unreadable/);
  assert.throws(() => delta(sample(0), {...sample(10), counters: {}}), /inventory/);
  assert.throws(() => delta(sample(0), {...sample(10), resets: {wal: 'changed'}}), /statistics reset/);
  assert.throws(() => delta(sample(0), {...sample(10), pgIo: {read_bytes: null}}), /inventory/);
  assert.equal(lsnBytes('1/0') - lsnBytes('0/FFFFFFFF'), 1n);
});

test('sample coverage rejects missing boundaries, >5% missing, late or duplicated samples', () => {
  const complete = Array.from({length: 21}, (_, i) => sample(10_000 * i, i));
  assert.doesNotThrow(() => sampleCoverage(complete, 0, 200_000));
  assert.doesNotThrow(() => sampleCoverage(complete.filter((_, i) => i !== 12), 0, 200_000));
  assert.throws(() => sampleCoverage(complete.filter((_, i) => i !== 12 && i !== 13), 0, 200_000), /more than 5%/);
  assert.throws(() => sampleCoverage(complete.slice(1), 0, 200_000), /boundary/);
  assert.throws(() => sampleCoverage(complete.slice(0, -1), 0, 200_000), /boundary/);
  assert.throws(() => sampleCoverage([...complete.slice(0, 4), complete[3], ...complete.slice(4)], 0, 200_000), /duplicate/);
  const late = complete.map((s, i) => i === 3 ? {...s, at: s.at + 5000} : s);
  assert.throws(() => sampleCoverage(late, 0, 200_000), /late/);
});

test('I/O validation distinguishes an observed zero from missing or unreadable counters', () => {
  assert.equal(cgroupIo('8:0 rbytes=0 wbytes=5')['io.8:0.rbytes'], 0);
  for (const raw of ['', '8:0 rbytes=5', '8:0 rbytes=NaN wbytes=0', '8:0 rbytes=1 rbytes=2 wbytes=3'])
    assert.throws(() => cgroupIo(raw));
});

test('tail uses only the second half and verifies the Send-to-counter reconciliation', () => {
  assert.equal(residualTail([sample(0), sample(10)], 10, 20), 10);
  assert.throws(() => residualTail([sample(0)], 10, 20), /missing second half/);
  assert.throws(() => residualTail([sample(10)], 10, NaN), /invalid rows/);
  const before = sample(0);
  const end = sample(10);
  end.counters.messages += 10;
  end.counters.terms += 2970;
  assert.equal(windowRows(before, end, end, 10).rowsPerSend, 297);
  assert.throws(() => windowRows(before, end, end, 11), /ACKs/);
});

test('amortized WAL includes the drain and vacuum wait and uses all committed Sends', () => {
  const before = sample(0, 10);
  const end = sample(10, 110);
  const drained = sample(20, 140);
  const closingStart = sample(30, 240);
  const closingEnd = sample(40, 280);
  end.counters.messages += 10;
  end.counters.terms += 2970;
  drained.counters.messages += 12;
  drained.counters.terms += 3564;
  for (const row of [closingStart, closingEnd]) {
    row.counters.messages = drained.counters.messages;
    row.counters.terms = drained.counters.terms;
    row.counters.autovacuum = 1;
  }
  closingEnd.counters.vacuum = 1;
  const {inside, total} = windowRows(before, end, drained, 12);
  assert.deepEqual(windowWal(before, closingStart, closingEnd, inside, total.messages), {
    wal: 10, amortizedWal: 22.5, closingWal: 40,
  });
  closingEnd.counters.autovacuum++;
  assert.throws(() => windowWal(before, closingStart, closingEnd, inside, total.messages), /autovacuum overlapped closing VACUUM/);
});
