import test from 'node:test';
import assert from 'node:assert/strict';
import { judgments, rehearsal } from './judge.ts';
import { schedule } from './plan.ts';
import { drop, rejection, result, sample } from './test-fixture.ts';
import type { Result, Sample } from './validity.ts';

const rounds = [1, 2, 3, 4];
const clean = () => rounds.flatMap(round => [result('M', round), result('TE', round)]);
const verdict = (rows: Result[], id: string, rate = 'S1') => judgments(rows)
  .find(row => row.rate === rate && row.arm === 'TE')!.criteria.find(row => row.id === id)!;
const replace = (rows: Result[], index: number, s: Sample) => {
  const { cell } = rows[index];
  rows[index] = result(cell.arm, cell.round, s, cell.rate);
};

test('an X admission 503 is valid, fails T1 and keeps both censored latency verdicts', () => {
  const rows = clean(), s = rejection();
  s.send.p95 = 12;
  s.send.p99 = 25;
  for (const i of [1, 3, 5, 7]) replace(rows, i, s);
  assert.deepEqual(rows[1].reasons, []);
  assert.equal(verdict(rows, 'T1').status, 'NOT MET');
  const l1 = verdict(rows, 'L1'), l2 = verdict(rows, 'L2');
  assert.equal(l1.status, 'NOT MET');
  assert.equal(l2.status, 'NOT MET');
  assert.equal(l1.ratio, 1.2);
  assert.equal(l2.ratio, 1.25);
  assert.equal(l1.censored, true);
  assert.equal(l2.censored, true);
});

test('T1 includes a valid X failure from an M-invalid round, ratios exclude it', () => {
  const rows = clean(), s = drop();
  s.send.p95 = s.send.p99 = 500;
  replace(rows, 7, s);
  replace(rows, 6, drop());
  assert.deepEqual(rows[7].reasons, []);
  assert.equal(verdict(rows, 'T1').status, 'NOT MET');
  assert.deepEqual(verdict(rows, 'T1').rounds, rounds);
  assert.deepEqual(verdict(rows, 'L1').rounds, [1, 2, 3]);
  assert.equal(verdict(rows, 'L1').ratio, 1);
  assert.equal(verdict(rows, 'L1').censored, true);
  assert.equal(verdict(rows, 'L2').status, 'MET');
});

test('T1 detects any admitted-send shortfall, queue-full counter or dropped iteration', () => {
  const short = sample();
  short.send.offered++;
  const queue = sample();
  queue.channelQueueFull = queue.serverRejected = 1;
  for (const row of [short, queue, drop()]) {
    const rows = clean();
    replace(rows, 1, row);
    assert.deepEqual(rows[1].reasons, []);
    assert.equal(verdict(rows, 'T1').status, 'NOT MET');
    assert.equal(verdict(rows, 'L2').censored, true);
  }
});

test('three valid X and M rounds still require three paired rounds for every S1 ratio', () => {
  const rows = clean();
  rows[0].reasons.push('M setup failure');
  rows[3].reasons.push('X setup failure');
  assert.equal(verdict(rows, 'T1').status, 'MET');
  for (const id of ['L1', 'L2', 'S1h', 'S1t', 'D1', 'D2 Channel list', 'D2 Topic readers']) {
    assert.equal(verdict(rows, id).status, 'NOT EVALUATED');
    assert.deepEqual(verdict(rows, id).rounds, [3, 4]);
  }
});

test('fewer than three valid X cells or M cells are separate gates', () => {
  for (const deficient of ['M', 'TE'] as const) {
    const rows = clean().filter(row => row.cell.arm !== deficient || row.cell.round <= 2);
    for (const id of ['T1', 'L1', 'L2', 'D1']) assert.equal(verdict(rows, id).status, 'NOT EVALUATED');
    assert.match(verdict(rows, 'T1').reason!, new RegExp(`fewer than 3 valid ${deficient === 'M' ? 'M' : 'X'}`));
  }
});

test('D1 flags candidate edge backlog, with no validity, throughput or ratio exclusion', () => {
  const rows = clean(), s = sample();
  s.edges[1].queued = 100;
  replace(rows, 7, s);
  assert.deepEqual(rows[7].reasons, []);
  assert.equal(verdict(rows, 'T1').status, 'MET');
  const d1 = verdict(rows, 'D1');
  assert.equal(d1.status, 'MET');
  assert.deepEqual(d1.rounds, rounds);
  assert.deepEqual(d1.edgeBacklog, [4]);
});

test('D1 flags edge backlog only in the paired rounds it aggregates', () => {
  const rows = clean(), s = sample();
  s.edges[1].queued = 100;
  replace(rows, 7, s);
  replace(rows, 6, drop());
  const d1 = verdict(rows, 'D1');
  assert.deepEqual(d1.rounds, [1, 2, 3]);
  assert.deepEqual(d1.edgeBacklog, []);
});

test('ratio thresholds include the registered bound and D2 judges each read metric', () => {
  const rows = clean(), s = sample();
  s.send.p95 = 11;
  s.send.p99 = 24;
  s.slotP50 = 1.15;
  s.slotP95 = 2.5;
  s.dbCpuPerSend = 0.002 * 1.15;
  s.channels.p95 = 11;
  s.topics.p95 = 11.001;
  for (const i of [1, 3, 5, 7]) replace(rows, i, s);
  for (const id of ['L1', 'L2', 'S1h', 'S1t', 'D1', 'D2 Channel list']) assert.equal(verdict(rows, id).status, 'MET', id);
  assert.equal(verdict(rows, 'D2 Topic readers').status, 'NOT MET');
});

test('M spread gates at >10%, using S1 p95 and S2 accepted/s and slot p50', () => {
  const rows = clean();
  const m = sample();
  m.send.p95 = 11;
  replace(rows, 0, m);
  assert.equal(verdict(rows, 'L1').status, 'MET');
  m.send.p95 = 11.001;
  assert.equal(verdict(rows, 'L1').status, 'NOT EVALUATED');

  const s2 = rounds.flatMap(round => [result('M', round, sample(), 'S2'), result('TE', round, sample(), 'S2')]);
  replace(s2, 0, m);
  assert.equal(verdict(s2, 'T2', 'S2').status, 'MET'); // Send p95 is censored.
  m.slotP50 = 1.11;
  assert.equal(verdict(s2, 'T2', 'S2').status, 'NOT EVALUATED');
  m.slotP50 = 1;
  m.send.accepted = m.send.responses[0].count = m.send.attempted = 8200;
  assert.equal(verdict(s2, 'S2h', 'S2').status, 'MET');
  m.send.accepted = m.send.responses[0].count = m.send.attempted = 8300;
  assert.equal(verdict(s2, 'S2h', 'S2').status, 'NOT EVALUATED');
});

test('rehearsal uses two alternating M rounds and the one-sided inclusive 5% median gate', () => {
  const rows: (Result & { sample: Sample })[] = schedule('rehearsal').map(cell => ({ cell, reasons: [], sample: sample() }));
  rows.filter(row => row.cell.overhead && row.cell.image === 'timed').forEach(row => { row.sample.send.p95 = 10.5; });
  assert.equal(rehearsal(rows).ready, true);
  const timed = rows.at(-1)!;
  timed.sample.send.p95 = 10.51;
  assert.equal(rehearsal(rows).ready, false);
  timed.sample.send.p95 = 8;
  assert.equal(rehearsal(rows).ready, true);
  rows[0].reasons.push('M baseline saturated at S1');
  assert.equal(rehearsal(rows).ready, false);
});
