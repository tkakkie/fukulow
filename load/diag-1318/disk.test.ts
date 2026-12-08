import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { createOutput, guardBytes, guardWindowDisk, sessionDisk } from './disk.ts';

function paths(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-disk-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return {dir, out: join(dir, 'out'), docker: join(dir, 'docker')};
}
const sizes = {docker: 187, output: 52};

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
