import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpuList } from '../harness-core/cpusets.ts';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { checkComposePlacement, checkLiveQuota, cgroupParent, serviceCpus } from './placement.ts';

const rendered = () => Object.fromEntries(Object.entries(serviceCpus).map(([service, cpus]) =>
  [service, { cgroup_parent: cgroupParent, cpuset: cpuList(cpus) }]));

test('Compose uses the #796 slice and the #1558 app/DB split', () => {
  checkComposePlacement(rendered());
  assert.deepEqual([...serviceCpus.app, ...serviceCpus.db].sort((a, b) => a - b), sets796.server);
  for (const broken of [{ cpuset: '0,1,2' }, { cgroup_parent: 'system.slice' }, { cpuset: '2,4' }]) {
    const cfg = rendered();
    Object.assign(cfg.app, broken);
    assert.throws(() => checkComposePlacement(cfg), /placement/);
  }
});

test('Compose and live placement reject quotas even inside the correct cpuset', () => {
  for (const quota of [{ cpus: 3 }, { cpu_quota: 10_000 }, { deploy: { resources: { limits: { cpus: '3' } } } }]) {
    const cfg = rendered();
    Object.assign(cfg.db, quota);
    assert.throws(() => checkComposePlacement(cfg), /quota/);
  }
  checkLiveQuota(0, 0, 'max 100000\n');
  assert.throws(() => checkLiveQuota(0, 0, '100000 100000'));
  assert.throws(() => checkLiveQuota(3e9, 0, 'max 100000'));
});
