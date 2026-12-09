import assert from 'node:assert/strict';
import test from 'node:test';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { parseQueue } from '../launcher/queue.ts';
import { workloadLabelValue } from '../slice5/ubuntu-options.ts';
import { breakdownApp, breakdownJob, breakdownPatch, breakdownQueue, breakdownSchedule, verifyBreakdownLaunch } from './breakdown-plan.ts';
import { plan } from './plan.ts';
import { parseRunArgs, selectRun } from './run-selection.ts';
import { workloadOptions } from './workload-options.ts';

const sha = 'a'.repeat(40);

test('the breakdown pins the app and preserves both full D-100 workloads and fixtures', () => {
  const { selection, p, orderedSteps } = selectRun(parseRunArgs(['--breakdown-1321', '--harness-sha', sha, '--out', '/runs/1321']).values);
  assert.equal(selection?.commit, breakdownApp);
  assert.equal(selection?.patch, breakdownPatch);
  assert.deepEqual(breakdownSchedule(orderedSteps).map(row => row.id), [
    'D-100-r1-baseline-stock', 'D-100-r1-baseline-timed', 'D-100-r1-move-timed', 'D-100-r1-move-stock',
  ]);
  assert.equal(selection?.readLanes, 'all');
  assert.deepEqual(p, plan(false));
  assert.deepEqual(orderedSteps, [
    { part: 'D', size: 100, round: 1, arm: 'baseline' },
    { part: 'D', size: 100, round: 1, arm: 'move' },
  ]);
  const scenarios = workloadOptions(p, orderedSteps[1]).options.scenarios!;
  assert.deepEqual(Object.keys(scenarios), ['reader', 'send', 'move', 'channels', 'topic0', 'topic1', 'topic2', 'topic3']);
  assert.ok('rate' in scenarios.send && 'rate' in scenarios.channels);
  assert.equal(scenarios.send.rate, 250);
  assert.equal(scenarios.channels.rate, 500);
  for (const extra of [['--read-lanes', 'all'], ['--send-rate', '250'], ['--commit', breakdownApp], ['--diagnostic'], ['--rehearsal']])
    assert.throws(() => selectRun(parseRunArgs(['--breakdown-1321', '--harness-sha', sha, ...extra]).values), /fixes the app/);
});

test('the queue requests one launcher job with disk and cleanup guards', () => {
  const queue = parseQueue(JSON.stringify(breakdownQueue('/repo/1321', sha, '/runs/1321', '/runs/HOST-BUSY')));
  assert.equal(queue.jobs.length, 1);
  const [job] = queue.jobs;
  assert.equal(job.issue, 1321);
  assert.deepEqual(job.command, ['node', 'load/move/run.ts', '--breakdown-1321', '--harness-sha', sha, '--out', '/runs/1321/DIAGNOSTIC-D100']);
  assert.equal(job.commit, sha);
  assert.equal(job.workloadLabel, workloadLabelValue);
  assert.equal(job.thermalSampleSeconds, 5);
  assert.equal(job.minFreeGiB, 40);
  assert.throws(() => breakdownQueue('/repo/1321', 'aaaaaaa', '/runs/1321', '/runs/HOST-BUSY'), /full harness SHA/);
});

test('runtime requires #796 Linux, the full clean pin, the job claim and that session idle check', () => {
  const marker = '/runs/HOST-BUSY', session = 'session', output = '/runs/1321/DIAGNOSTIC-D100';
  const env = { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: breakdownJob, FUKULOW_LAUNCH_SESSION: session };
  const read = (path: string) => {
    if (path === marker) return formatHostBusy(breakdownJob, [breakdownJob], new Date(0), session);
    assert.equal(path, '/runs/1321/1321-breakdown-idle.json');
    return JSON.stringify({ launchSession: session });
  };
  assert.deepEqual(verifyBreakdownLaunch('linux', env, sha, sha, '', output, read), { job: breakdownJob, marker, session });
  assert.throws(() => verifyBreakdownLaunch('darwin', env, sha, sha, '', output, read), /Ubuntu/);
  assert.throws(() => verifyBreakdownLaunch('linux', env, sha, sha, '?? file', output, read), /clean tree/);
  assert.throws(() => verifyBreakdownLaunch('linux', {}, sha, sha, '', output, read), /launcher claim/);
  assert.throws(() => verifyBreakdownLaunch('linux', env, sha, sha, '', output, path => path === marker ? read(path) : '{}'), /idle checks/);
});
