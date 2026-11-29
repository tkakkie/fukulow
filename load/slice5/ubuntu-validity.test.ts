import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { stages } from '../harness-core/stages.ts';
import { parseProcStat } from '../harness-core/thermal.ts';
import { nights, partA, rounds } from './config.ts';
import { createAttempt, finishNight } from './run.ts';
import { serverBusyPercent } from './server-cpu.ts';
import { bootProblems } from './ubuntu-host.ts';
import { judgeIdentity } from './ubuntu-judgment.ts';
import { verifyContainer } from './ubuntu-placement.ts';

function invalidSummary(invalidReasons: string[]) {
  let summary: { verdicts: { status: string; reasons: string[] }[] } | undefined;
  const exit = finishNight({ output: '/unused', parts: ['A'], plan: { rounds, cellsA: [partA.cells[0]], cellsB: [] }, results: [],
    save: (_, data) => { summary = data as typeof summary; }, writePartDArtifact: (_, write) => write() },
  { scope: nights.u1.scope, night: 'u1', smoke: false, failed: false, interrupted: '', faults: [], cleanupErrors: [],
    armCommits: nights.u1.commits, pins: nights.u1.commits, invalidReasons });
  assert.equal(exit, 1);
  assert.ok(summary?.verdicts.length && summary.verdicts.every(v => v.status === 'INVALID' && invalidReasons.every(reason => v.reasons.includes(reason))));
}

test('an effective cpuset mismatch is retained and invalidates the run', () => {
  const id = 'a'.repeat(64);
  const inspect = () => JSON.stringify([42, '2,4,6,10,12,14', 'fukulow796.slice', id]);
  const read = (path: string) => path.endsWith('/cgroup') ? `0::/fukulow796.slice/docker-${id}.scope\n`
    : path.endsWith('/status') ? 'Cpus_allowed_list:\t2,4,6,10,12,14\n' : '2,4,6,10,12\n';
  const problems: string[] = [];
  assert.throws(() => verifyContainer('app', 'server', row => {
    assert.deepEqual(row.effective, [2, 4, 6, 10, 12]);
    if (row.problem) problems.push(row.problem);
  }, inspect, read), /INVALID placement/);
  assert.deepEqual(problems, ['container cgroup or process cpuset mismatch']);
  invalidSummary(problems);
});

test('a boot id or boot check change invalidates the run', () => {
  const before = { bootId: 'a', check: { exit: 0, stdout: '{"changed":[]}', stderr: '' } };
  assert.deepEqual(bootProblems(before, { ...before }), []);
  const changedBoot = bootProblems(before, { ...before, bootId: 'b' });
  assert.match(changedBoot[0], /boot id changed/);
  invalidSummary(changedBoot);
  const changedCheck = bootProblems(before, { ...before, check: { ...before.check, stdout: '{}' } });
  assert.match(changedCheck[0], /check failed or changed/);
  invalidSummary(changedCheck);
});

test('Part B saturation uses the mean over server CPUs only', () => {
  const before = parseProcStat('cpu 500 0 0 500 0 0 0 0\ncpu0 10 0 0 90 0 0 0 0\ncpu1 10 0 0 90 0 0 0 0\ncpu2 10 0 0 90 0 0 0 0\ncpu3 10 0 0 90 0 0 0 0');
  const after = parseProcStat('cpu 900 0 0 900 0 0 0 0\ncpu0 10 0 0 190 0 0 0 0\ncpu1 110 0 0 90 0 0 0 0\ncpu2 10 0 0 190 0 0 0 0\ncpu3 90 0 0 110 0 0 0 0');
  assert.equal(serverBusyPercent(before, after, [1, 3]), 90);
  assert.equal(serverBusyPercent(before, after, [0, 1, 2, 3]), 45);
  assert.ok(Number.isNaN(serverBusyPercent(before, after, [1, 4])));
});

test('an Ubuntu result-failure never reruns', async () => {
  const faults: string[] = [];
  const attempt = createAttempt(() => {}, () => '', faults, () => {}, () => true);
  const calls: boolean[] = [];
  await assert.rejects(attempt('D', 'D-1-B', async rerun => { calls.push(rerun); return 'infrastructure'; }, result => result), /result-failure/);
  assert.deepEqual(calls, [false]);
  assert.deepEqual(faults, ['D-1-B: result-failure: infrastructure']);
});

test('an Ubuntu setup-failure stops for a new quoted go without auto-rerun', async () => {
  const faults: string[] = [];
  const attempt = createAttempt(() => {}, () => '', faults, () => {}, () => false);
  const calls: boolean[] = [];
  await assert.rejects(attempt('A', 'A-1-B', async rerun => { calls.push(rerun); throw new Error('seed'); }), /setup-failure/);
  assert.deepEqual(calls, [false]);
  assert.deepEqual(faults, ['A-1-B: setup-failure: seed']);
});

test('short Ubuntu stages carry a never-evidence status', t => {
  const dir = mkdtempSync(join(tmpdir(), 'slice5-stage-test-'));
  t.after(() => rmSync(dir, { recursive: true }));
  for (const mode of ['smoke', 'rehearsal'] as const) {
    const stage = stages(dir, mode, undefined, { includeStage: true });
    stage.startSampling();
    stage.write({ failed: false, interrupted: false });
    const status = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
    assert.equal(status.stage, mode);
    assert.equal(status.outcome, 'success');
    assert.equal(status.sampling, true);
    assert.equal(status.evidence, false);
  }
});

test('Ubuntu judging requires the full pins and preserves artifact identity', () => {
  const run = { arm: 'A' as const, commit: nights.u1.commits.A };
  assert.equal(judgeIdentity(run, nights.u1.commits).commit, 'f7fe08a');
  assert.equal(run.commit, nights.u1.commits.A);
  assert.equal(judgeIdentity({ ...run, commit: run.commit.slice(0, 12) }, nights.u1.commits).commit, '');
});
