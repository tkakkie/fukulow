import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setImmediate as yieldLoop } from 'node:timers/promises';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { runSession } from './session.ts';
import { openSwapLog, startSwapBlock } from './swap-series.ts';

const block = {round: 2, block: 'G1', diagnostic: true, section: 'workload' as const, operation: 'edit'};
const containers = {app: 'a'.repeat(64), db: 'b'.repeat(64)};

function swapSources(): NonNullable<Parameters<typeof startSwapBlock>[6]> {
  let n = 0;
  return {
    swapContainer: async (id: string) => ({id: {value: id}, cgroup: {value: '/docker-' + id}}),
    readHostSwap: async () => ({pswpin: {value: ++n}, pswpout: {value: 0}, swapTotalKiB: {value: 2048}, swapFreeKiB: {value: 1024}}),
    readContainerSwap: async identity =>
      ({...identity, swapCurrentBytes: {value: 0}, swapMaxBytes: {value: 'max'}, pgmajfault: {value: n * 4}}),
  };
}

test('swap logs start, periodic and end rows with shared clocks, deltas and collection time', {timeout: 3000}, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-swap-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const swap = await openSwapLog(dir);
  let sawPeriodic!: () => void;
  const periodic = new Promise<void>(resolve => { sawPeriodic = resolve; });
  const stop = await startSwapBlock(block, 10, containers, true, AbortSignal.timeout(2000),
    async row => {
      await swap.save(row);
      if ('phase' in row && row.phase === 'periodic') sawPeriodic();
    }, swapSources());
  await periodic;
  await stop();
  const bytes = await readFile(join(dir, 'swap.jsonl'));
  const rows = bytes.toString().trim().split('\n').map(line => JSON.parse(line));
  assert.equal(rows[0].phase, 'start');
  assert.equal(rows.at(-1)?.phase, 'end');
  const ticks = rows.slice(1, -1);
  assert.ok(ticks.length >= 1);
  assert.ok(ticks.every(row => row.phase === 'periodic'));
  assert.equal(rows[0].host.pswpinDeltaPages.value, null);
  assert.equal(rows[0].db.pgmajfaultDelta.value, null);
  for (const row of rows.slice(1)) {
    assert.equal(row.host.pswpinDeltaPages.value, 1);
    assert.equal(row.db.pgmajfaultDelta.value, 4);
  }
  for (const row of rows) {
    assert.equal(row.label, 'RECORD ONLY');
    for (const [key, value] of Object.entries(block)) assert.equal(row[key], value);
    assert.ok(row.started >= row.scheduled && row.finished >= row.started);
    assert.equal(row.atMs, performance.timeOrigin + row.started);
    assert.equal(row.collectorMs, row.finished - row.started);
  }
  assert.deepEqual(await swap.seal(), {swapSha256: sha256(bytes)});
});

test('a block can start and finish when a swap source throws synchronously', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const failure = new Error('container source failed');
  const stop = await startSwapBlock(block, 5000, containers, true, new AbortController().signal, async () => {}, {
    ...swapSources(), swapContainer: () => { throw failure; },
  });
  await stop();
  const warnings = warn.mock.calls.map(call => call.arguments);
  assert.equal(warnings.length, 2);
  assert.match(warnings[0][0], /workload, start/);
  assert.match(warnings[1][0], /workload, end/);
  assert.ok(warnings.every(([, cause]) => cause === failure));
});

test('a block can finish after swap saves reject during sampling and shutdown', {timeout: 3000}, async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const failure = new Error('swap save failed');
  let sawPeriodic!: () => void;
  const periodic = new Promise<void>(resolve => { sawPeriodic = resolve; });
  const stop = await startSwapBlock(block, 10, containers, true, AbortSignal.timeout(2000), async row => {
    if ('phase' in row && row.phase === 'periodic') sawPeriodic();
    throw failure;
  }, swapSources());
  await periodic;
  await stop();
  const warnings = warn.mock.calls.map(call => call.arguments);
  assert.match(warnings[0][0], /workload, start/);
  assert.ok(warnings.some(([message]) => /workload, periodic\)/.test(message)));
  assert.match(warnings.at(-1)?.[0], /workload, end/);
  assert.ok(warnings.every(([, cause]) => cause === failure));
});

test('a periodic wait failure is reported before the block ends', async t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const failure = new Error('swap wait failed');
  const tickSignal = new AbortController().signal;
  t.mock.method(AbortSignal, 'any', () => tickSignal);
  t.mock.method(tickSignal, 'throwIfAborted', () => { throw failure; });
  const phases: unknown[] = [];
  const stop = await startSwapBlock(block, 5000, containers, true, new AbortController().signal, async row => {
    if ('phase' in row) phases.push(row.phase);
  }, swapSources());
  await yieldLoop();
  assert.equal(warn.mock.calls.length, 1);
  assert.match(warn.mock.calls[0].arguments[0], /periodic loop/);
  assert.equal(warn.mock.calls[0].arguments[1], failure);
  await stop();
  assert.deepEqual(phases, ['start', 'end']);
});

test('swap log creation failure leaves save safe and reports a null seal hash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-swap-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'swap.jsonl');
  await writeFile(path, 'existing log');
  const swap = await openSwapLog(dir);
  await assert.doesNotReject(() => swap.save({phase: 'start'}));
  assert.equal(await readFile(path, 'utf8'), 'existing log');
  const seal = await swap.seal();
  assert.equal(seal.swapSha256, null);
  assert.match(seal.swapError ?? '', /EEXIST/);
});

test('swap log write failure leaves save safe and invalidates the seal hash', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-swap-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const path = join(dir, 'swap.jsonl');
  const swap = await openSwapLog(dir);
  await swap.save({phase: 'start'});
  await rename(path, join(dir, 'partial.jsonl'));
  await mkdir(path);
  await assert.doesNotReject(() => swap.save({phase: 'periodic'}));
  await rename(path, join(dir, 'blocked'));
  await rename(join(dir, 'partial.jsonl'), path);
  await assert.doesNotReject(() => swap.save({phase: 'end'}));
  assert.equal(await readFile(path, 'utf8'), '{"phase":"start"}\n');
  const seal = await swap.seal();
  assert.equal(seal.swapSha256, null);
  assert.match(seal.swapError ?? '', /EISDIR/);
});

test('the session seal includes swap.jsonl even when the run stops before the first block', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'ed287-session-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const out = join(dir, 'run');
  const error = new Error('stopped before stack setup');
  await assert.rejects(runSession({out, scratch: dir, signal: new AbortController().signal, mode: 'rehearsal',
    pins: {harness: '', revision: '', patchHash: '', app: '', platform: '', smoke: true},
    guard: async () => { throw error; }, verifyEnd: () => {}}), error);
  const seal = JSON.parse(await readFile(join(out, 'seal.json'), 'utf8'));
  assert.equal(seal.complete, false);
  assert.equal(seal.swapSha256, sha256(await readFile(join(out, 'swap.jsonl'))));
});
