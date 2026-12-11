import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test, type TestContext } from 'node:test';
import { cpus796 } from '../harness-core/frequency-layout.ts';
import { sleepUnits, timerServices, updateUnits, type HostRecord } from '../harness-core/host-record.ts';
import { checkLauncherPreflight, ubuntuHostProblems } from './ubuntu-host.ts';
import { launchRecordProblems } from './ubuntu-launch-record.ts';
import { launcherArtifacts, workloadLabelValue } from './ubuntu-options.ts';

const cleanHost: HostRecord = {
  at: '', platform: 'linux', kernel: '', cpuModel: null, logicalCpus: 16, governors: { performance: [...cpus796] },
  energyPreference: null, maxFrequencyKHz: null, boost: '0', policyBoost: { 0: [...cpus796] }, powerProfile: 'performance',
  memoryBytes: 0, meminfoKiB: null, swappiness: null, loadAverage: [], ac: [{ supply: 'AC', online: true }], temperaturesC: null,
  fanControl: null, fansRpm: null, platformProfile: 'performance', disk: null, docker: null, snapHold: 'absent',
  updateUnits: [...updateUnits, ...timerServices].map(unit => ({ unit, enabled: 'disabled', active: 'inactive' })),
  sleepUnits: sleepUnits.map(unit => ({ unit, enabled: 'masked', active: 'inactive' })),
};

function launchFiles(t: TestContext) {
  const dir = mkdtempSync(`${tmpdir()}/slice5-host-test-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const launch = launcherArtifacts({ session: 'session-1', job: 'u2', marker: `${dir}/HOST-BUSY` }, dir);
  const write = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
  const host = { ...cleanHost, launchSession: launch.session };
  const check = { launchSession: launch.session, ok: true, maxTctlC: 50, tctlC: 50, record: host };
  const cooldown = { launchSession: launch.session, ok: true, maxTctlC: 50, maxWaitSeconds: 1200 };
  const job = { name: launch.job, exit: 0, out: dir, thermalSampleSeconds: 5, workloadLabel: workloadLabelValue, confirmations: { airflow: { quote: 'airflow' } } };
  const session = { id: launch.session, outcome: 'done', hostBusy: 'released', jobs: [job] };
  write(launch.hostBefore, host);
  write(launch.hostAfter, host);
  write(launch.launchCheck, check);
  write(launch.cooldown, cooldown);
  write(launch.sessionPath, session);
  write(launch.clockEvents, { launchSession: launch.session, cursor: 'cursor', ok: true, events: [], unparsed: 0 });
  writeFileSync(launch.thermalPath, '');
  return { dir, launch, write, host, check, cooldown, session, job };
}

test('Ubuntu host validation rejects registered CPU, power and Linux condition mismatches', () => {
  assert.deepEqual(ubuntuHostProblems(cleanHost), []);
  for (const [edit, problem] of [
    [{ platform: 'darwin' }, /registered Ubuntu CPU count/],
    [{ logicalCpus: 12 }, /registered Ubuntu CPU count/],
    [{ powerProfile: 'balanced' }, /^powerprofilesctl is not performance$/],
    [{ powerProfile: null }, /^powerprofilesctl is unreadable$/],
    [{ governors: null }, /CPU governors differ/],
    [{ boost: '1' }, /boost is 1/],
    [{ policyBoost: null }, /per-CPU boost/],
    [{ platformProfile: 'balanced' }, /platform profile/],
    [{ ac: [] }, /not on AC power/],
  ] satisfies [Partial<HostRecord>, RegExp][]) {
    assert.match(ubuntuHostProblems({ ...cleanHost, ...edit }).join('\n'), problem);
  }
});

test('launcher preflight rejects cooldown, thermal, session and host mismatches', t => {
  const { launch, write, host, check, cooldown } = launchFiles(t);
  assert.doesNotThrow(() => checkLauncherPreflight(launch));
  for (const edit of [{ launchSession: 'wrong' }, { ok: false }, { maxTctlC: 51 }, { maxWaitSeconds: 1201 }]) {
    write(launch.cooldown, { ...cooldown, ...edit });
    assert.throws(() => checkLauncherPreflight(launch), /mismatched launcher cooldown/);
  }
  write(launch.cooldown, cooldown);
  for (const edit of [{ launchSession: 'wrong' }, { ok: false }, { tctlC: 51 }, { tctlC: null }, { maxTctlC: 51 }]) {
    write(launch.launchCheck, { ...check, ...edit });
    assert.throws(() => checkLauncherPreflight(launch), /mismatched launcher preflight/);
  }
  write(launch.launchCheck, check);
  write(launch.hostBefore, { ...host, launchSession: 'wrong' });
  assert.throws(() => checkLauncherPreflight(launch), /mismatched launcher preflight/);
  write(launch.hostBefore, { ...host, boost: '1' });
  assert.throws(() => checkLauncherPreflight(launch), /boost is 1/);
  write(launch.hostBefore, host);
  write(launch.launchCheck, { ...check, record: { ...host, powerProfile: 'balanced' } });
  assert.throws(() => checkLauncherPreflight(launch), { message: 'powerprofilesctl is not performance' });
  write(launch.launchCheck, check);
  rmSync(launch.thermalPath);
  assert.throws(() => checkLauncherPreflight(launch), /mismatched launcher preflight/);
});

test('launcher final validation rejects incomplete or unreadable session.json', t => {
  const { launch, dir, write, session, job } = launchFiles(t);
  assert.deepEqual(launchRecordProblems(launch, dir), []);
  for (const edit of [{ id: 'wrong' }, { outcome: 'failed' }, { hostBusy: 'held' }, { jobs: [job, job] }, { jobs: [] },
    ...[{ name: 'wrong' }, { exit: 1 }, { out: '/wrong' }, { thermalSampleSeconds: 4 }, { workloadLabel: 'wrong' }, { confirmations: {} }]
      .map(jobEdit => ({ jobs: [{ ...job, ...jobEdit }] }))]) {
    write(launch.sessionPath, { ...session, ...edit });
    assert.deepEqual(launchRecordProblems(launch, dir), ['launcher session did not complete under the registered settings']);
  }
  rmSync(launch.sessionPath);
  assert.deepEqual(launchRecordProblems(launch, dir), ['launcher session record is unavailable']);
});

test('launcher final validation rejects changed or unreadable host-after.json', t => {
  const { launch, dir, write, host } = launchFiles(t);
  assert.deepEqual(launchRecordProblems(launch, dir), []);
  for (const edit of [{ launchSession: 'wrong' }, { platformProfile: 'balanced' }]) {
    write(launch.hostAfter, { ...host, ...edit });
    assert.deepEqual(launchRecordProblems(launch, dir), ['launcher post-run host conditions differ']);
  }
  rmSync(launch.hostAfter);
  assert.deepEqual(launchRecordProblems(launch, dir), ['launcher post-run host record is unavailable']);
});
