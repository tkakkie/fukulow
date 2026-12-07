import assert from 'node:assert/strict';
import { mkdirSync, statSync, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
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
