import assert from 'node:assert/strict';
import test from 'node:test';
import { baselineSpread, checkWindow, choose, compare, costs, decide, needsD1b, walWinners, type Result } from './judge.ts';
import type { loadStageS } from './search.ts';
import { schedule, seconds, type Window } from './plan.ts';

const row = (window: Window = {rate: 50, arm: 'D0', repeat: 1}): Result => ({
  ...window, accepted: window.rate * seconds[window.rate], acceptedInWindow: window.rate * seconds[window.rate],
  dropped: 0, p50: 10, p95: 20, p99: 30,
  rowsPerSend: 297, wal: 100, amortizedWal: 120, closingWal: 20, io: 100, cpu: 1, duty: 0.5, indexScans: [0], tail: 18_000,
});
const offered = row().accepted;
const baseline = row();

test('C1–C6 pass at the registered boundaries and fail independently', () => {
  const edge = {...baseline, accepted: offered - 0.001 * offered, acceptedInWindow: 0.99 * offered,
    dropped: 0.001 * offered, p95: 22, p99: 35,
    wal: 110, amortizedWal: 126, io: 115, cpu: 1.1};
  assert.ok(Object.values(costs(baseline, edge, offered, [0])).every(Boolean));
  const cases = [
    ['C1', {acceptedInWindow: edge.acceptedInWindow - 1}], ['C1', {dropped: edge.dropped + 1}],
    ['C2', {p95: edge.p95 + 0.01}], ['C2', {p99: edge.p99 + 0.01}],
    ['C3', {wal: edge.wal + 0.01}], ['C3', {amortizedWal: edge.amortizedWal + 0.01}],
    ['C4', {io: edge.io + 0.01}], ['C5', {cpu: edge.cpu + 0.01}], ['C6', {duty: 0.5001}],
  ] as const;
  for (const [criterion, change] of cases) assert.equal(costs(baseline, {...edge, ...change}, offered, [0])[criterion], false, criterion);
  assert.equal(costs(baseline, edge, offered, [0, 1]).C6, false);
  const windows = schedule().map(window => {
    const result = row(window);
    if (window.arm === 'D1a') result.acceptedInWindow = result.accepted * 0.99 - 1;
    return result;
  });
  assert.ok(compare(windows, false).every(({candidates}) => candidates.find(c => c.arm === 'D1a')?.cost.C1 === false));
});

test('D1b requires a permitted D1a failure and schedules two repeats at each rate', () => {
  const pass = costs(baseline, baseline, offered, [0]);
  assert.equal(needsD1b([pass, pass]), false);
  assert.equal(needsD1b([pass, {...pass, C3: false}]), true);
  assert.equal(needsD1b([{...pass, C1: false}, {...pass, C3: false}]), false);
  assert.equal(needsD1b([{...pass, C2: false}, {...pass, C5: false}]), false);
  assert.equal(needsD1b([{...pass, C5: false}]), false);
  assert.deepEqual(schedule(true).map(({rate, arm, repeat}) => [rate, arm, repeat]),
    [[50, 'D1b', 1], [50, 'D1b', 2], [250, 'D1b', 1], [250, 'D1b', 2]]);
  assert.doesNotThrow(() => compare([...schedule(), ...schedule(true)].map(row), true));
  assert.throws(() => compare([...schedule(), ...schedule(true).slice(0, 2)].map(row), true), /window/);
});

test('validity requires every window, finite values, D0 throughput and bounded repeat spread', () => {
  const windows = schedule().map(row);
  assert.doesNotThrow(() => compare(windows, false));
  assert.throws(() => compare(windows.slice(1), false), /missing/);
  assert.throws(() => compare(windows.toReversed(), false), /out-of-order/);
  assert.doesNotThrow(() => checkWindow({...baseline, acceptedInWindow: offered * 0.99, rowsPerSend: 297 * 1.1}));
  assert.doesNotThrow(() => checkWindow({...baseline, amortizedWal: 99.99}));
  assert.doesNotThrow(() => checkWindow({...baseline, accepted: offered + 1}));
  assert.throws(() => checkWindow({...baseline, accepted: offered + 2}), /invalid window metrics/);
  assert.throws(() => checkWindow({...baseline, acceptedInWindow: offered * 0.99 - 1}), /D0/);
  assert.throws(() => checkWindow({...baseline, acceptedInWindow: offered + 1}), /invalid window metrics/);
  assert.throws(() => checkWindow({...baseline, rowsPerSend: 267}), /rows per Send/);
  assert.throws(() => checkWindow({...baseline, rowsPerSend: 327}), /rows per Send/);
  assert.throws(() => checkWindow({...baseline, p99: NaN}), /unreadable/);
  assert.throws(() => checkWindow({...baseline, indexScans: [NaN]}), /invalid/);
  assert.doesNotThrow(() => baselineSpread(baseline, {...baseline, wal: 102}));
  assert.throws(() => baselineSpread(baseline, {...baseline, wal: 103}), /WAL/);
  assert.throws(() => baselineSpread(baseline, {...baseline, acceptedInWindow: offered * 0.9}), /TPS/);
});

function stageS(cold: number[], risks: ('SAFE' | 'AT RISK' | 'OUT')[] = []): ReturnType<typeof loadStageS> {
  return [{cell: 'T1-224-V1', levels: ([0, 3000, 18000, 116000] as const).map((tail, i) => ({
    tail, coldMs: cold[i], warmMs: 10, risk: risks[i] ?? 'SAFE', gain: {coldMs: cold[i] - cold[0], warmMs: 0},
  }))}];
}

test('R2, R3, and adoption use all required rates and refuse out-of-range gains', () => {
  const windows = schedule().map(row);
  assert.equal(decide(compare(windows, false), stageS([100, 100, 100, 300])).recommendation, 'R2');
  const interpolated = windows.map(w => w.arm === 'D0' ? {...w, tail: 16_500} : w);
  assert.equal(decide(compare(interpolated, false), stageS([100, 100, 120, 300])).recommendation, 'R2');
  const expensive = windows.map(w => w.arm !== 'D0' ? {...w, wal: 190, amortizedWal: 200} : w);
  const gain = stageS([100, 120, 200, 400]);
  assert.equal(decide(compare(expensive, false), gain).recommendation, 'R3');
  assert.equal(decide(compare(windows, false), gain).recommendation, 'DO NOT ADOPT'); // no tail reduction
  const reduced = windows.map(w => w.arm === 'D1a' ? {...w, tail: 3000} : w);
  assert.equal(decide(compare(reduced, false), gain).recommendation, 'D1a');
  const oneRate = reduced.map(w => w.rate === 250 && w.arm === 'D1a' ? {...w, tail: 18_000} : w);
  assert.equal(decide(compare(oneRate, false), gain).recommendation, 'DO NOT ADOPT');
  const outside = reduced.map(w => w.arm === 'D0' ? {...w, tail: 116_001} : w);
  assert.equal(decide(compare(outside, false), gain).recommendation, 'NOT DECIDABLE');
  const outsideOneRate = reduced.map(w => w.rate === 250 && w.arm === 'D0' ? {...w, tail: 116_001} : w);
  assert.equal(decide(compare(outsideOneRate, false), gain).recommendation, 'NOT DECIDABLE');
  const weakerGain = reduced.map(w => w.rate === 250 && w.arm === 'D0' ? {...w, tail: 9_000} : w);
  assert.equal(decide(compare(weakerGain, false), gain).recommendation, 'DO NOT ADOPT');
});

test('an unknown candidate risk leaves the recommendation open only when it could change the winner', () => {
  const shape = stageS([100, 100, 105, 105], ['SAFE', 'SAFE', 'AT RISK', 'SAFE']);
  const windows = schedule().map(window => ({...row(window), ...(window.arm === 'D1a' ? {tail: 3000} :
    window.arm === 'D2' ? {tail: 8000, amortizedWal: 105, closingWal: 16} : {})}));
  assert.equal(decide(compare(windows, false), shape).recommendation, 'NOT DECIDABLE');
  const higherClosing = windows.map(w => w.arm === 'D2' ? {...w, closingWal: 17} : w);
  assert.equal(decide(compare(higherClosing, false), shape).recommendation, 'D1a');
});

test('choice uses lowest WAL, 2% simplicity and D2 closing WAL; conflicting rate winners stay unresolved', () => {
  const windows = [...schedule(), ...schedule(true)].map(row);
  const rank = (w: Result, a: number, b: number, c: number, closing = 20) => ({...w,
    amortizedWal: w.arm === 'D1a' ? a : w.arm === 'D1b' ? b : w.arm === 'D2' ? c : 120,
    closingWal: w.arm === 'D2' ? closing : 20,
  });
  assert.equal(choose(compare(windows.map(w => rank(w, 121, 122, 120, 16)), true), ['D1a', 'D1b', 'D2']), 'D1b');
  assert.equal(choose(compare(windows.map(w => rank(w, 130, 140, 120, 16)), true), ['D1a', 'D1b', 'D2']), 'D2');
  assert.equal(choose(compare(windows.map(w => rank(w, 130, 140, 120, 17)), true), ['D1a', 'D2']), 'D1a');
  const split = compare(windows.map(w => rank(w, 130, w.rate === 50 ? 120 : 140, 150)), true);
  assert.deepEqual(walWinners(split, ['D1a', 'D1b']), [{rate: 50, arm: 'D1b'}, {rate: 250, arm: 'D1a'}]);
  assert.equal(choose(split, ['D1a', 'D1b']), 'NOT DECIDABLE');
  assert.equal(choose(split.slice(0, 1), ['D1a']), 'NOT DECIDABLE');
});

test('split sessions preserve the full order and stop before a dependent D1b decision', async () => {
  const {pending, selectRate} = await import('./session.ts');
  const windows = schedule().map(row);
  assert.deepEqual(selectRate(pending([]).left, 50), schedule().slice(0, 6));
  assert.throws(() => selectRate(pending([]).left, 250), /next registered rate/);
  assert.deepEqual(selectRate(pending(windows.slice(0, 6)).left, 250), schedule().slice(6));
  assert.deepEqual(pending(windows).left, []);
  assert.throws(() => pending([...windows, row(schedule(true)[0])]), /out-of-order/);
  const costFailure = windows.map(w => w.arm === 'D1a' ? {...w, wal: 120} : w);
  assert.deepEqual(pending(costFailure).left, schedule(true));
  assert.deepEqual(pending([...costFailure, ...schedule(true).slice(0, 2).map(row)]).left, schedule(true).slice(2));
});

test('an unknown risk class can block a WAL winner only if the unknown contender could change it', () => {
  const shape = stageS([100, 100, 105, 105], ['SAFE', 'SAFE', 'AT RISK', 'SAFE']);
  const windows = schedule().map(window => ({...row(window), ...(window.arm === 'D1a' ? {tail: 3000} :
    window.arm === 'D2' ? {tail: 8000, amortizedWal: 105, closingWal: window.rate === 50 ? 16 : 17} : {})}));
  const result = decide(compare(windows, false), shape);
  assert.equal(result.recommendation, 'NOT DECIDABLE');
  assert.deepEqual(result.walWinners, [{rate: 50, arm: 'D1a'}, {rate: 250, arm: 'D1a'}]);
});
