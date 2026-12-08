import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, statSync, statfsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { preflightDiskMinimum } from '../slice5/ubuntu-host.ts';
import type { Manifest } from './physical-fixture.ts';

export const guardBytes = 50_000_000_000;

export function sessionDisk({bytes, snapshot}: Pick<Manifest, 'bytes' | 'snapshot'>, walBudget: number) {
  const remaining = Math.ceil(1.5 * bytes) + guardBytes + walBudget;
  return {remaining, docker: Math.max(bytes, snapshot.bytes) + remaining, output: snapshot.bytes + preflightDiskMinimum};
}

type DiskIO = {stat: (path: string) => {dev: number}; statfs: (path: string) => {bavail: number; bsize: number}};
export function createOutput(out: string, dockerRoot: string, bytes: {docker: number; output: number},
  {stat = statSync, statfs = statfsSync}: Partial<DiskIO> = {}) {
  const parent = dirname(out); // The output directory must be fresh.
  const device = (path: string) => {
    try {
      const {dev} = stat(path);
      return Number.isSafeInteger(dev) && dev > 0 ? dev : undefined;
    } catch { return undefined; }
  };
  const dbDevice = device(dockerRoot), outDevice = device(parent);
  const shared = dbDevice === undefined || outDevice === undefined || dbDevice === outDevice;
  for (const [path, size] of [[dockerRoot, bytes.docker], [parent, bytes.output]] as const) {
    const required = shared ? bytes.docker + bytes.output : size;
    const {bavail, bsize} = statfs(path);
    const free = bavail * bsize;
    assert.ok(Number.isSafeInteger(bavail) && Number.isSafeInteger(bsize) && bsize > 0 &&
      Number.isSafeInteger(required) && required >= 0 && Number.isSafeInteger(free) && free >= required,
      `disk preflight at ${path} requires ${required} bytes, available ${free}`);
  }
  mkdirSync(out, {mode: 0o700});
}

export async function guardWindowDisk<T>(diskFree: (signal: AbortSignal) => Promise<number>, dir: string, parent: AbortSignal,
  run: (signal: AbortSignal) => Promise<T>,
  pause: (signal: AbortSignal) => Promise<void> = signal => sleep(1000, undefined, {signal})) {
  const stop = new AbortController(), fault = new AbortController();
  const signal = AbortSignal.any([parent, fault.signal]);
  const guard = AbortSignal.any([signal, stop.signal]);
  let consecutive = 0;
  const check = async (initial: boolean) => {
    const free = await diskFree(guard).catch((error: unknown) => {
      guard.throwIfAborted();
      // execFile sets killed on its own timeout, even though an external SIGTERM also sets signal.
      const failure = error as {code?: unknown; killed?: boolean; signal?: string} | null;
      if (failure?.signal !== 'SIGTERM' || failure.killed !== true || failure.code !== null) throw error;
      appendFileSync(join(dir, 'disk-timeouts.ndjson'), JSON.stringify({at: Date.now(), initial, consecutive: ++consecutive}) + '\n');
      if (initial) throw error;
      if (consecutive > 3) throw new Error('WAL check disk observer timed out four times in a row', {cause: error});
      return null;
    });
    if (free !== null) {
      assert.ok(free >= guardBytes, 'database filesystem below WAL check disk reserve');
      consecutive = 0;
    }
    const {bavail, bsize} = statfsSync(dir);
    assert.ok(bavail * bsize >= 2 ** 30, 'output filesystem below WAL check disk reserve');
  };
  await check(true);
  const watch = (async () => {
    while (!guard.aborted) {
      await pause(guard);
      guard.throwIfAborted();
      await check(false);
    }
  })().catch(error => { if (!guard.aborted) fault.abort(error); });
  try {
    const value = await run(signal);
    signal.throwIfAborted();
    return value;
  } catch (error) {
    signal.throwIfAborted();
    throw error;
  } finally {
    stop.abort();
    await watch;
  }
}
