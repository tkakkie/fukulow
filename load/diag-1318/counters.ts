import assert from 'node:assert/strict';
import { nearestRank } from '../harness-core/nearest-rank.ts';
import { limits, sampleSeconds } from './plan.ts';

export type Counters = Record<string, number>;
export type Sample = {
  target: number; at: number; lsn: string; resets: Record<string, string>;
  counters: Counters; pgIo: Record<string, number | null>;
  visibility: {pages: number; visible: number; frozen: number};
  catalog: {pages: number; visible: number; frozen: number; tuples: number; sinceVacuum: number};
  progress: unknown[];
};

export function count(value: unknown, key: string): number {
  assert.ok(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0, `unreadable or invalid ${key}`);
  return value;
}

function difference(a: Counters, b: Counters) {
  assert.deepEqual(Object.keys(a).sort(), Object.keys(b).sort(), 'counter inventory changed');
  return Object.fromEntries(Object.entries(a).map(([key, before]) => {
    const after = b[key];
    assert.ok(Number.isFinite(before) && before >= 0 && Number.isFinite(after) && after >= before, `unreadable or reset counter ${key}`);
    return [key, after - before];
  }));
}

export function delta(a: Sample, b: Sample) {
  assert.deepEqual(a.resets, b.resets, 'statistics reset');
  const read = (io: Sample['pgIo']) => Object.fromEntries(Object.entries(io).filter((entry): entry is [string, number] => entry[1] !== null));
  return {counters: difference(a.counters, b.counters), pgIo: difference(read(a.pgIo), read(b.pgIo))};
}

export function cgroupIo(raw: string) {
  const result: Counters = {};
  const observed = new Set<string>();
  for (const line of raw.trim().split('\n')) {
    const [device, ...fields] = line.trim().split(/\s+/);
    assert.ok(/^\d+:\d+$/.test(device) && !observed.has(device), 'unreadable io.stat device');
    observed.add(device);
    for (const field of fields) {
      const match = /^(\w+)=(\d+)$/.exec(field);
      assert.ok(match, 'unreadable io.stat field');
      const key = `io.${device}.${match[1]}`;
      assert.ok(!(key in result), 'duplicate io.stat field');
      result[key] = count(Number(match[2]), key);
    }
    for (const key of ['rbytes', 'wbytes']) count(result[`io.${device}.${key}`], key);
  }
  return result;
}

export function sampleCoverage(samples: Sample[], start: number, duration: number) {
  const step = sampleSeconds * 1000;
  const windows = duration / step;
  assert.ok(Number.isInteger(windows) && windows > 0 && samples[0]?.target === start &&
    samples.at(-1)?.target === start + duration, 'missing window boundary');
  let previous: Sample | undefined;
  for (const sample of samples) {
    assert.ok(Number.isFinite(sample.at) && Math.abs(sample.at - sample.target) < step / 2 &&
      (sample.target - start) % step === 0 && (!previous || sample.target > previous.target),
    'wrong, late, or duplicate sample');
    if (previous) delta(previous, sample);
    previous = sample;
  }
  assert.ok((windows + 1 - samples.length) * step <= duration * limits.missingSamples, 'missing samples for more than 5%');
}

export function tailSample({visibility, catalog, target}: Sample, rowsPerSend: number) {
  assert.ok(Number.isFinite(rowsPerSend) && rowsPerSend > 0, 'invalid rows per Send');
  assert.ok(catalog.pages > 0 && catalog.tuples > 0 && visibility.visible <= visibility.pages, 'invalid tail geometry');
  const tail = (visibility.pages - visibility.visible) * (catalog.tuples / catalog.pages) / rowsPerSend;
  assert.ok(Number.isFinite(tail) && tail >= 0, 'invalid residual tail');
  return {target, tail, unfrozen: 1 - catalog.frozen / catalog.pages};
}

export function residualTail(samples: Sample[], midpoint: number, rowsPerSend: number) {
  const tail = samples.filter(s => s.target >= midpoint).map(sample => tailSample(sample, rowsPerSend).tail);
  assert.ok(tail.length, 'missing second half of window');
  return nearestRank(tail.sort((a, b) => a - b), 0.95)!;
}
