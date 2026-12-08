import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate as yieldToWatcher } from 'node:timers/promises';
import { createOutput, guardBytes, guardWindowDisk, sessionDisk } from './disk.ts';

function paths(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-disk-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return {dir, out: join(dir, 'out'), docker: join(dir, 'docker')};
}
const sizes = {docker: 187, output: 52};
const timeout = Object.assign(new Error('df timed out'), {code: null, killed: true, signal: 'SIGTERM'});
const available = guardBytes + 1;

function diskSequence(t: TestContext, samples: (number | Error)[]) {
  const {dir} = paths(t);
  const sample = async () => {
    const next = samples.shift();
    assert.ok(next !== undefined, 'unexpected disk poll');
    if (next instanceof Error) throw next;
    return next;
  };
  let poll: () => void;
  const pause = (signal: AbortSignal) => new Promise<void>(resolve => {
    const abort = () => resolve();
    signal.addEventListener('abort', abort, {once: true});
    poll = () => { signal.removeEventListener('abort', abort); resolve(); };
  });
  const run = (polls: number) => guardWindowDisk(sample, dir, new AbortController().signal, async signal => {
    for (let i = 0; i < polls; i++) {
      poll();
      await yieldToWatcher();
      signal.throwIfAborted();
    }
  }, pause);
  const timeouts = () => readFileSync(join(dir, 'disk-timeouts.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return {run, timeouts};
}

test('WAL check disk guard requires its first observation and records a timeout before starting traffic', async t => {
  const {run, timeouts} = diskSequence(t, [timeout]);
  await assert.rejects(run(0), timeout);
  assert.deepEqual(timeouts().map(({initial, consecutive}) => [initial, consecutive]), [[true, 1]]);
});

test('WAL check disk guard records three tolerated timeouts and a good poll resets the streak', async t => {
  const {run, timeouts} = diskSequence(t, [available, timeout, timeout, timeout, available, timeout, timeout, timeout]);
  await run(7);
  assert.deepEqual(timeouts().map(({consecutive}) => consecutive), [1, 2, 3, 1, 2, 3]);
});

test('WAL check disk guard stops at the fourth consecutive timeout', async t => {
  const {run, timeouts} = diskSequence(t, [available, timeout, timeout, timeout, timeout]);
  await assert.rejects(run(4), /timed out four times in a row/);
  assert.deepEqual(timeouts().map(({consecutive}) => consecutive), [1, 2, 3, 4]);
});

test('WAL check disk guard stops on a reserve breach or another disk error after a timeout', async t => {
  for (const [next, error] of [[guardBytes - 1, /database filesystem below WAL check disk reserve/],
    [new Error('unreadable df output'), /unreadable df output/],
    [Object.assign(new Error('df killed externally'), {code: null, killed: false, signal: 'SIGTERM'}), /df killed externally/]] as const) {
    await t.test(String(error), async t => {
      const {run, timeouts} = diskSequence(t, [available, timeout, next]);
      await assert.rejects(run(2), error);
      assert.equal(timeouts().length, 1);
    });
  }
});

test('WAL check disk guard aborts a running cell when PostgreSQL free space reaches the reserve', async t => {
  const {dir} = paths(t);
  let polls = 0;
  await assert.rejects(guardWindowDisk(async () => ++polls === 1 ? guardBytes + 1 : guardBytes - 1,
    dir, new AbortController().signal,
    signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('interrupted')), {once: true}))),
  /database filesystem below WAL check disk reserve/);
  assert.equal(polls, 2);
});

test('disk preflight refuses a shared filesystem when each write fits alone and creates nothing', t => {
  const {dir, out, docker} = paths(t);
  assert.throws(() => createOutput(out, docker, sizes, {
    stat: () => ({dev: 1}), statfs: () => ({bsize: 1, bavail: 200}),
  }), /requires 239 bytes, available 200/);
  assert.deepEqual(readdirSync(dir), []);
});

test('disk preflight accepts separate filesystems with room for their own writes', t => {
  const {out, docker} = paths(t);
  createOutput(out, docker, sizes, {
    stat: path => ({dev: path === docker ? 1 : 2}),
    statfs: path => ({bsize: 1, bavail: path === docker ? 187 : 52}),
  });
  assert.ok(existsSync(out));
});

test('disk preflight accepts a shared filesystem with room for the total', t => {
  const {out, docker} = paths(t);
  createOutput(out, docker, sizes, {stat: () => ({dev: 1}), statfs: () => ({bsize: 1, bavail: 239})});
  assert.ok(existsSync(out));
});

test('disk preflight sums unknown identities and refuses unreadable space before creating output', t => {
  const {dir, out, docker} = paths(t);
  const unreadable = () => { throw new Error('unreadable filesystem'); };
  for (const stat of [unreadable, () => ({dev: NaN}), () => ({dev: 0})]) {
    assert.throws(() => createOutput(out, docker, sizes, {stat, statfs: () => ({bsize: 1, bavail: 200})}), /requires 239 bytes/);
  }
  assert.throws(() => createOutput(out, docker, sizes, {statfs: unreadable}), /unreadable filesystem/);
  assert.deepEqual(readdirSync(dir), []);
});

test('timed disk sizing includes staging and extraction but checks only remaining space after restore', () => {
  const snapshot = {file: 'verified-cluster.tar', bytes: 36_000_000_000, systemIdentifier: '42', sha256: 'x'} as const;
  const disk = sessionDisk({bytes: 34_000_000_000, snapshot}, 2_000_000_000);
  assert.deepEqual(disk, {docker: 139_000_000_000, remaining: 103_000_000_000, output: snapshot.bytes + 40 * 1024 ** 3});
});
