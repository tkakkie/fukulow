import assert from 'node:assert/strict';
import test from 'node:test';
import { measurementSlice, sets796 } from '../../harness-core/frequency-layout.ts';
import { probeImage } from './frequency-containers.ts';
import { requireMeasurementSlice, sharedContainerCpuReadback, standaloneServerArgs } from './standalone-containers.ts';

test('standalone Docker options use the supplied workload union and preserve the PostgreSQL command', () => {
  assert.deepEqual(standaloneServerArgs({ server: [2, 10], client: [3, 13], housekeeping: [0, 15] }), [
    '--cgroup-parent', measurementSlice, '--cpuset-cpus', '2,3,10,13',
    '--entrypoint', 'taskset', probeImage, '-c', '2,10', 'docker-entrypoint.sh', 'postgres',
  ]);
  assert.deepEqual(standaloneServerArgs(), [probeImage]);
});

test('standalone CPU placement requires a readable slice containing both workload sets', () => {
  assert.doesNotThrow(() => requireMeasurementSlice(sets796, path => {
    assert.equal(path, `/sys/fs/cgroup/${measurementSlice}/cpuset.cpus.effective`);
    return '1-6,9-14\n';
  }));
  assert.throws(() => requireMeasurementSlice({ server: [2, 4], client: [9, 13] }, () => '1-6'),
    /excludes requested CPUs 9,13/);
  assert.throws(() => requireMeasurementSlice(sets796, () => { throw new Error('ENOENT'); }),
    /cannot read fukulow796\.slice effective cpuset/);
});

test('standalone readback rejects a container outside the slice or with a clipped cpuset', () => {
  const id = 'a'.repeat(64);
  assert.throws(() => sharedContainerCpuReadback(`${id} 123`, sets796, () => '0::/system.slice/docker.scope\n'),
    /shared container is outside fukulow796\.slice/);
  const read = (path: string) => path === '/proc/123/cgroup'
    ? `0::/${measurementSlice}/docker-${id}.scope\n` : '2,4,6,10,12,14\n';
  assert.throws(() => sharedContainerCpuReadback(`${id} 123`, sets796, read), /shared container effective cpuset is 2,4,6,10,12,14/);
});
