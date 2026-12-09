import assert from 'node:assert/strict';
import test from 'node:test';
import { counterDeltas } from './pool-before-after-diagnostic-counters.ts';
import { backingDevice, containerCgroupPath, parseCpuStat, parseDiskDevice, parseMounts, parsePressure, parseSockstat }
  from './pool-before-after-diagnostic-linux.ts';

test('parses cgroup v2 CPU stats, Linux PSI, and namespace socket counts', () => {
  assert.deepEqual(parseCpuStat('usage_usec 123\nuser_usec 118\nnr_throttled 1\nthrottled_usec 5\n'),
    {usage_usec:123,nr_throttled:1,throttled_usec:5});
  assert.deepEqual(parseCpuStat('usage_usec 12'),{usage_usec:12,nr_throttled:null,throttled_usec:null});
  assert.deepEqual(parsePressure('some avg10=0.10 avg60=0.01 avg300=0.00 total=28\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0'),
    {some:{avg10:0.10,avg60:0.01,avg300:0,total:28},full:{avg10:0,avg60:0,avg300:0,total:0}});
  assert.deepEqual(parseSockstat('sockets: used 12\nTCP: inuse 7 orphan 1 tw 2 alloc 16 mem 6\n'),
    {sockets:{used:12},TCP:{inuse:7,orphan:1,tw:2,alloc:16,mem:6}});
});

test('maps Docker init PID cgroups and Docker root mounts to Linux counters', () => {
  const mounts = parseMounts([
    '10 1 8:1 / / rw - ext4 /dev/sda1 rw',
    '11 10 8:2 / /var/lib/docker rw - ext4 /dev/sda2 rw',
    '12 10 0:31 /system.slice /sys/fs/cgroup rw - cgroup2 cgroup rw',
  ].join('\n'));
  assert.equal(backingDevice('/var/lib/docker/volumes',mounts),'8:2');
  assert.equal(backingDevice('/var/lib/docker-other',mounts),'8:1');
  assert.equal(containerCgroupPath('0::/system.slice/docker-abcd.scope\n','abcd',mounts),'/sys/fs/cgroup/docker-abcd.scope');
  assert.equal(containerCgroupPath('0::/system.slice/docker-abcd.scope\n','other',mounts),undefined);
  const disk = parseDiskDevice('8 2 sda2 1 2 3 4 5 6 7 8 9 10 11','8:2');
  assert.equal(disk.name,'sda2');
  assert.equal(disk.counters.in_flight,9);
  assert.equal(disk.counters.weighted_io_ms,11);
});

test('cgroup CPU counter deltas preserve missing fields and reject a reset', () => {
  const first = parseCpuStat('usage_usec 100\nnr_throttled 2');
  const second = parseCpuStat('usage_usec 190\nnr_throttled 3');
  assert.deepEqual(counterDeltas(second,first),{usage_usec:90,nr_throttled:1,throttled_usec:null});
  assert.deepEqual(counterDeltas(first,second),{usage_usec:null,nr_throttled:null,throttled_usec:null});
  assert.throws(() => parseCpuStat('not a sample'),/Missing CPU usage counter/);
});
