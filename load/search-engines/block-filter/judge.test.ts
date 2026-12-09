import assert from 'node:assert/strict';
import test from 'node:test';
import { batches, caches, clients, histories, walCells } from './config.ts';
import { exactIds } from './exactness.ts';
import { judge, type RunData } from './judge.ts';
import { makeCase, type Sample } from './search.ts';
import { traffic } from './wal.ts';
import { cells, type Window } from './workload.ts';

const sample = (ms = 100): Sample => ({ status: 'ok', ms, buffers: { hit: 3, read: 1 },
  explain: { Plan: { 'Node Type': 'Result', 'Actual Rows': 1, 'Actual Loops': 1 },
    'Execution Time': 1, 'Planning Time': 1 } });
const group = () => Array.from({ length: clients }, () => sample());
const allCells = histories.flatMap(cells);

function complete(): RunData {
  const verified = allCells.map(cell => ({ ...cell, passed: true, classified: true,
    query: makeCase([], ['query']), actual: { rows: [], work: { checked: 10, positive: 2, dirty: 0, rechecked: 5 } },
    expected: { count: 0, rows: [] }, live: 10 }));
  const windows = allCells.flatMap(cell => caches.flatMap(cache =>
    (cell.history === 1 ? ['block', 'production'] as const : ['block'] as const).map(engine => ({
      ...cell, cache, engine, primer: cache === 'warm' ? group() : [],
      batches: Array.from({ length: batches }, (_, i) => ({ samples: group(),
        cold: cache === 'cold' ? { restarted: true, dropped: true, postmaster: `2026-01-01 00:00:0${i}+00` } : undefined })),
    }))));
  const wal = walCells.map(cell => {
    const work = traffic(cell, false);
    const sends = work.reduce((sum, c) => sum + c.sends, 0);
    const lowTraffic = cell.id === 'short/many' ? 198 : 0;
    return { id: cell.id, sends, messageWal: sends * 500, messageWalPerSend: 500,
      normalWal: sends * 100, forcedWal: sends * 100, drainWal: sends * 400,
      relationBytes: sends * 10, searchWalPerSend: 600, searchBytesPerSend: 10,
      filterBytes: sends, maxFilterBytes: 100, maxBodyBytes: 16_000, cappedBlocks: 0,
      normalBlocks: 1, forcedFull: 2, drainedPartial: lowTraffic + 1, lagging: work[0].sends,
      lowTraffic, pendingAfterNormal: sends, inline: true, pending: 0, sealedMessages: sends };
  });
  return { exact: exactIds.map(id => ({ id, passed: true })), verified, windows, wal, cancelledChecks: [] };
}

const find = (data: RunData, history: Window['history'], cache: Window['cache'],
  engine: Window['engine'] = 'block') =>
  data.windows.find(w => w.history === history && w.cache === cache && w.engine === engine && w.scope === 20 && w.name === 'pair')!;

test('a complete diagnostic at the inclusive limits adopts nothing', () => {
  const data = complete();
  const w = find(data, 1, 'warm');
  w.batches.forEach(b => { b.samples = b.samples.map(() => sample(500)); });
  const result = judge(data, true, true);
  assert.equal(result.verdict, 'CONTINUE DIAGNOSIS');
  assert.equal(result.evidence, false);
  assert.equal(result.adoption, false);
  assert.equal(judge(data, true, false).verdict, 'UNJUDGED');
});

test('abandon on a missed hit in either exactness inventory', () => {
  const data = complete();
  data.exact[0].passed = false;
  data.verified[0].expected = { count: 1, rows: [['id', 'time']] };
  const result = judge(data, true, true);
  assert.equal(result.verdict, 'ABANDON');
  assert.match(result.abandon.join('\n'), /Exactness: exhausted\/rare/);
  assert.match(result.abandon.join('\n'), /Oracle mismatch: 1\/1\/rare/);
});

test('one timeout or slow execution at each history and cache suffices', () => {
  for (const history of histories) {
    for (const cache of caches) {
      const data = complete();
      const w = find(data, history, cache);
      w.batches[0].samples[0] = sample(2_001);
      assert.match(judge(data, true, true).abandon[0], /exceeded 2000 ms/);
      w.batches[0].samples[0] = { status: 'cancelled', ms: 1_999, error: 'SQLSTATE 57014' };
      assert.equal(judge(data, true, true).verdict, 'ABANDON');
      assert.equal(judge(data, false, true).verdict, 'ABANDON');
    }
  }
  const cancelledCheck = complete();
  cancelledCheck.cancelledChecks.push('history-1');
  assert.equal(judge(cancelledCheck, false, true).verdict, 'ABANDON');
  const warmup = complete();
  find(warmup, 10, 'warm').primer[0] = sample(2_001);
  assert.equal(judge(warmup, true, true).verdict, 'ABANDON');
});

test('W1 p95 is independent by class, scope and cache', () => {
  for (const cache of caches) {
    const data = complete();
    const samples = find(data, 1, cache).batches[0].samples;
    samples[0] = sample(800);
    assert.equal(judge(data, true, true).verdict, 'CONTINUE DIAGNOSIS');
    samples[1] = sample(501);
    assert.deepEqual(judge(data, true, true).abandon, [`p95 exceeded 500 ms: block/1/20/pair/${cache}`]);
  }
});

test('10x p95, production reference and long-Message WAL do not trigger the cutoffs', () => {
  const data = complete();
  find(data, 10, 'cold').batches[0].samples.fill(sample(1_800));
  find(data, 1, 'cold', 'production').batches[0].samples[0] =
    { status: 'cancelled', ms: 2_001, error: 'SQLSTATE 57014' };
  const long = data.wal.find(w => w.id === 'original/many')!;
  long.drainWal += long.sends * 1_000;
  long.searchWalPerSend += 1_000;
  assert.equal(judge(data, true, true).verdict, 'CONTINUE DIAGNOSIS');
});

test('WAL includes both the forced seal and final drain in each short layout', () => {
  for (const id of ['short/hot', 'short/many']) {
    const data = complete();
    const row = data.wal.find(w => w.id === id)!;
    row.drainWal++;
    row.searchWalPerSend = (row.normalWal + row.forcedWal + row.drainWal) / row.sends;
    assert.deepEqual(judge(data, true, true).abandon, [`Search WAL exceeded 600 B per short Send: ${id}`]);
    row.drainWal = 0;
    row.searchWalPerSend = (row.normalWal + row.forcedWal) / row.sends;
    assert.equal(judge(data, true, true).verdict, 'INVALID');
  }
});

test('missing, duplicate and partial records cannot continue', () => {
  const modifications: ((d: RunData) => unknown)[] = [
    d => d.exact.pop(),
    d => d.verified.pop(),
    d => d.windows.splice(0, 1, d.windows[1]),
    d => d.wal.pop(),
    d => { d.wal[0].pending = 1; },
    d => { d.wal[0].pendingAfterNormal = 0; },
    d => { d.verified[0].classified = false; },
    d => find(d, 1, 'cold').batches[0].samples.pop(),
    d => find(d, 1, 'cold').batches.splice(0, 1),
    d => { find(d, 1, 'cold').batches[0].cold!.dropped = false; },
    d => { find(d, 1, 'cold').batches[0].samples[0] = sample(NaN); },
    d => { find(d, 1, 'cold').batches[0].samples[0] = { status: 'invalid', ms: 1, error: 'connection lost' }; },
  ];
  assert.equal(judge(complete(), false, true).verdict, 'INVALID');
  for (const modify of modifications) {
    const data = complete();
    modify(data);
    assert.equal(judge(data, true, true).verdict, 'INVALID', modify.toString());
  }
});
