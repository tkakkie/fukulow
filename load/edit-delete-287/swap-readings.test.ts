import assert from 'node:assert/strict';
import { test } from 'node:test';
import { measurementSlice } from '../harness-core/frequency-layout.ts';
import { counterDelta, readContainerSwap, readHostSwap, swapContainer } from './swap-readings.ts';

const reader = (files: Record<string, string>) => async (path: string) => {
  if (!Object.hasOwn(files, path)) throw new Error('ENOENT');
  return files[path];
};
const value = <T>(value: T) => ({value});

test('host swap reads both vmstat counters and meminfo gauges with their native units', async () => {
  const read = reader({
    '/proc/vmstat': 'pswpin 42\npswpout 7\npgmajfault 999\n',
    '/proc/meminfo': 'MemTotal:     102400 kB\nSwapTotal: 8192 kB\nSwapFree:    0 kB\n',
  });
  assert.deepEqual(await readHostSwap(read), {
    pswpin: value(42), pswpout: value(7), swapTotalKiB: value(8192), swapFreeKiB: value(0),
  });
});

test('a missing file and malformed entries have independent null readings with reasons', async () => {
  const host = await readHostSwap(reader({'/proc/vmstat': 'pswpin -5\n'}));
  for (const reading of Object.values(host)) {
    assert.equal(reading.value, null);
    assert.ok(reading.reason);
  }
  assert.equal(host.swapFreeKiB.reason, '/proc/meminfo: ENOENT');

  const identity = {id: value('a'.repeat(64)), cgroup: value('/test.scope')};
  const container = await readContainerSwap(identity, reader({'/sys/fs/cgroup/test.scope/memory.swap.current': '53\n'}));
  assert.deepEqual(container.swapCurrentBytes, value(53));
  assert.deepEqual(container.swapMaxBytes, {value: null, reason: '/sys/fs/cgroup/test.scope/memory.swap.max: ENOENT'});
  assert.deepEqual(container.pgmajfault, {value: null, reason: '/sys/fs/cgroup/test.scope/memory.stat: ENOENT'});
});

test('container readings use the full Docker ID in the proc-resolved cgroup v2 path', async () => {
  const id = '123456789abc' + '0'.repeat(52);
  const group = `/${measurementSlice}/docker-${id}.scope`;
  const root = '/sys/fs/cgroup' + group;
  const read = reader({
    '/proc/37/cgroup': `1:cpu:/other\n0::${group}\n`,
    [`${root}/memory.swap.current`]: '1024\n',
    [`${root}/memory.swap.max`]: 'max\n',
    [`${root}/memory.stat`]: 'pgfault 17\npgmajfault 2\n',
  });
  const reference = id.slice(0, 12);
  const signal = new AbortController().signal;
  const identity = await swapContainer(reference, true, signal, read, async ref => {
    assert.equal(ref, reference);
    return `${id} 37`;
  });
  assert.deepEqual(await readContainerSwap(identity, read), {
    id: value(id), cgroup: value(group), swapCurrentBytes: value(1024), swapMaxBytes: value('max'), pgmajfault: value(2),
  });
  const short = await swapContainer(reference, true, signal, read, async () => `${reference} 37`);
  assert.equal(short.id.value, null);
  assert.match(short.cgroup.reason!, /full container ID/);

  const wrong = await swapContainer(reference, true, signal, reader({'/proc/37/cgroup': '0::/other.scope'}),
    async () => `${id} 37`);
  assert.equal(wrong.cgroup.value, null);
  assert.match(wrong.cgroup.reason!, /measurement slice/);
});

test('counter deltas retain zero and explain absent baselines, gaps and resets', () => {
  assert.deepEqual(counterDelta(value(30), value(18)), value(12));
  assert.deepEqual(counterDelta(value(0), value(0)), value(0));
  assert.deepEqual(counterDelta(value(30)), {value: null, reason: 'No previous sample in this block'});
  assert.deepEqual(counterDelta(value(30), {value: null, reason: 'ENOENT'}),
    {value: null, reason: 'Previous reading unavailable: ENOENT'});
  assert.deepEqual(counterDelta({value: null, reason: 'EACCES'}, value(30)), {value: null, reason: 'EACCES'});
  assert.deepEqual(counterDelta(value(5), value(30)), {value: null, reason: 'Counter decreased since the previous sample'});
});
