import assert from 'node:assert/strict';
import test from 'node:test';
import { cpuList } from '../harness-core/cpusets.ts';
import { measurementSlice, sets796 } from '../harness-core/frequency-layout.ts';
import { commandBudget } from './bounded-exec.ts';
import { inspectArmPlacement, readPinnedArmPlacement } from './ubuntu-placement.ts';

const pid = 1234;
const start = 123;
const id = 'a'.repeat(64);
const shortId = id.slice(0, 12);
const cgroup = `/${measurementSlice}/docker-${id}.scope`;
const statPath = `/proc/${pid}/stat`;
const cgroupPath = `/proc/${pid}/cgroup`;
const processPath = `/proc/${pid}/status`;
const effectivePath = `/sys/fs/cgroup${cgroup}/cpuset.cpus.effective`;
const configuredPath = `/sys/fs/cgroup${cgroup}/cpuset.cpus`;
const stat = (start: number) => `${pid} (postgres) S ${Array(18).fill(0).join(' ')} ${start}\n`;

test('pins the Compose container ID, PID, start time and cgroup at the point boundary', () => {
  const cpus = cpuList(sets796.server);
  const files = {
    [statPath]: stat(start), [cgroupPath]: `0::${cgroup}\n`, [processPath]: `Cpus_allowed_list:\t${cpus}\n`,
    [effectivePath]: cpus, [configuredPath]: cpus,
  };
  const entry = inspectArmPlacement(shortId, 'server', JSON.stringify([pid, cpus, measurementSlice, id]), path => files[path]);
  assert.equal(entry.problem, undefined);
  assert.deepEqual(entry.identity, { id, pid, start, cgroup });
  assert.equal(inspectArmPlacement('b'.repeat(12), 'server', JSON.stringify([pid, cpus, measurementSlice, id]),
    path => files[path]).problem, 'container is not running or its Docker ID does not match');
  assert.match(inspectArmPlacement(shortId, 'server', JSON.stringify([pid, cpus, 'wrong.slice', id]),
    path => files[path]).problem ?? '', /cpuset mismatch/);
});

test('rechecks container process identity, cgroup and CPU placement without Docker inspect', () => {
  const cpus = cpuList(sets796.client);
  const files = {
    [statPath]: stat(start), [cgroupPath]: `0::${cgroup}\n`, [processPath]: `Cpus_allowed_list:\t${cpus}\n`,
    [effectivePath]: cpus, [configuredPath]: cpus,
  };
  const entry = inspectArmPlacement(id, 'client', JSON.stringify([pid, cpus, measurementSlice, id]), path => files[path]);
  assert.deepEqual(readPinnedArmPlacement([entry], commandBudget(), path => files[path]), [entry]);
  for (const [path, value, problem] of [
    [statPath, stat(start + 1), /process identity changed/],
    [cgroupPath, '0::/user.slice\n', /cgroup changed/],
    [processPath, 'Cpus_allowed_list:\t1\n', /cpuset mismatch/],
    [effectivePath, '1', /cpuset mismatch/],
    [configuredPath, '1', /live container cpuset differs/],
  ] as const) {
    const [observed] = readPinnedArmPlacement([entry], commandBudget(), file => file === path ? value : files[file]);
    assert.match(observed.problem ?? '', problem);
  }
  const [missing] = readPinnedArmPlacement([entry], commandBudget(), file => {
    if (file === statPath) throw new Error('PID no longer exists');
    return files[file];
  });
  assert.match(missing.problem ?? '', /PID no longer exists/);
});
