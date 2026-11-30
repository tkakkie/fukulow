import test from 'node:test';
import assert from 'node:assert/strict';
import { cellWindow } from './window.ts';
import { ledger } from './traffic.ts';
import { arms, cellId, schedule } from './plan.ts';

test('the recorded Latin square has all S1 rounds before S2 and rehearsal has the exact overhead order', () => {
  const cells = schedule('recorded');
  assert.equal(cells.length, 32);
  for (const [offset, rate] of [[0, 'S1'], [16, 'S2']] as const)
    for (let round = 0; round < 4; round++) {
      const group = cells.slice(offset + round * 4, offset + (round + 1) * 4);
      assert.ok(group.every(cell => cell.rate === rate && cell.round === round + 1 && cell.image === 'timed'));
      assert.deepEqual(group.map(cell => cell.arm), [...arms.slice(round), ...arms.slice(0, round)]);
    }
  assert.deepEqual(schedule('rehearsal').slice(-4).map(cellId),
    ['overhead-r1-plain', 'overhead-r1-timed', 'overhead-r2-plain', 'overhead-r2-timed']);
});

test('paused checkpoint, 10s rewarm, 60s measured and 15s drain use fixed edges', async () => {
  let now = 0;
  const order: string[] = [];
  const edges = await cellWindow({
    signal: new AbortController().signal, now: () => now, async wait(at) { now = at; },
    warm(start, end) { order.push('warm'); assert.deepEqual([start, end], [0, 30000]); },
    async quiesce(from, deadline) { order.push('quiesce'); assert.deepEqual([from, deadline], [30000, 45000]); now += 3000; },
    checkpoint() { order.push('checkpoint'); now += 2000; },
    rewarm() { order.push('rewarm'); },
    async arm() { order.push('arm'); },
    async sample({ start, end }) { order.push('sample'); now = end; assert.deepEqual([start, end], [45000, 105000]); },
    async finish({ drain }) { order.push('finish'); assert.equal(now, drain); },
  });
  assert.deepEqual(order, ['warm', 'quiesce', 'checkpoint', 'rewarm', 'arm', 'sample', 'finish']);
  assert.equal(edges.drain, 120000);
});

test('client membership uses [t0, t1) starts, retains drain outcomes, and checks all lanes', () => {
  const rows = ledger();
  for (const [lane, id, start, end] of [
    ['send', 0, 999, 1001], ['send', 1, 1000, 1002], ['send', 2, 60999, 64000], ['channels', 0, 60999, 76001],
  ] as const) {
    rows.log(`TOPIC_BEGIN ${JSON.stringify([lane, id, start])}`);
    rows.log(`TOPIC_END ${JSON.stringify([lane, id, end, lane === 'send' ? 201 : 200, '', id + 1, false])}`);
  }
  rows.log('TOPIC_BEGIN ["send",3,61000]');
  const out = rows.measure(1000, 61000, { channels: 30000, reader: 120 }, 'S1', [
    { lane: 'send', at: 999, count: 1 }, { lane: 'send', at: 1000, count: 2 }, { lane: 'send', at: 61000, count: 1 },
  ]);
  assert.equal(out.send.accepted, 2);
  assert.equal(out.send.offered, 7500);
  assert.equal(out.send.dropped, 2);
  assert.equal(out.send.p99, 3);
  assert.equal(rows.inFlight(1000, true), 1);
  assert.equal(rows.inFlight(61000, true), 1);
  assert.equal(rows.inFlight(76000), 2);
  // A response stamped in the boundary millisecond may have ended after it.
  assert.equal(rows.inFlight(64000, true), 2);
});
