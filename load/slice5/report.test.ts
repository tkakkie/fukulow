import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { cpus796 } from '../harness-core/frequency-layout.ts';
import { sleepUnits, timerServices, updateUnits } from '../harness-core/host-record.ts';
import { nights, rounds, scope } from './config.ts';
import { parseTimeline, type RunD, type RunC, type RunB, type Counts } from './judge.ts';
import { channelLogSQL, prefillSQL, watchedRelationsSQL } from './fixture.ts';
import { load, mergeProblems, readResults, render, scorePartDFiles, verdicts } from './report.ts';
import { finishNight } from './run.ts';
import { launcherArtifacts, workloadLabelValue } from './ubuntu-options.ts';

const org = '11111111-1111-4111-8111-111111111111', ch = ['22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333'];
test('prefill SQL rejects non-UUID input and mismatched plans', () => {
  assert.throws(() => prefillSQL("x'; DROP TABLE messages; --", ch, [1, 1]));
  assert.throws(() => prefillSQL(org, ["2'--", ch[1]], [1, 1]));
  assert.throws(() => prefillSQL(org, ch, [1]));
  assert.throws(() => prefillSQL(org, ch, [1, -1]));
  assert.match(prefillSQL(org, ch, [5, 0]), /ARRAY\[5,0\]::int\[\]/);
});
test('channel_log rows only on A, guarded by the table presence', () => {
  assert.doesNotMatch(channelLogSQL('B', org, ch), /INSERT INTO channel_log/);
  assert.match(channelLogSQL('B', org, ch), /<> false/);
  assert.match(channelLogSQL('A', org, ch), /INSERT INTO channel_log/);
  assert.match(channelLogSQL('A', org, ch), /<> true/);
});

const night = (n: string, edit: Record<string, unknown> = {}) => ({
  metadata: { night: n, parts: n === '1' ? ['A'] : ['B','C','D'], node: 'v26.13.1', scope, smoke: false, commits: { B: 'b', A: 'a' }, images: { B: 'i', A: 'j' }, settingsHash: 's', k6Id: 'k', machine: {}, docker: {},
    harnessCommit: 'h', harnessHashes: { 'load/slice5/judge.ts': 'x' }, dirty: '', started: 't', ...edit },
  summary: { failed: false, interrupted: '', faults: [], cleanupErrors: [], finished: 't' }, results: [] as (RunD | RunC | RunB)[] });
test('nights that differ, fail, are smoke or dirty are run-level problems', () => {
  assert.deepEqual(mergeProblems(night('1'), night('2')), []);
  for (const edit of [{ parts: ['B','C'] }, { node: 'v1' }, { scope: 'wrong' }, { images: { B: 'x', A: 'j' } }, { settingsHash: 'other' }, { smoke: true }, { dirty: ' M run.ts' }, { k6Id: 'other' }, { harnessCommit: 'h2' }, { harnessHashes: { 'load/slice5/judge.ts': 'y' } }])
    assert.ok(mergeProblems(night('1'), night('2', edit)).length, JSON.stringify(edit));
  const failed = night('2'); failed.summary.interrupted = 'hard timeout';
  assert.ok(mergeProblems(night('1'), failed).length);
});
test('empty nights never pass', () => {
  const v = verdicts(night('1'), night('2'));
  assert.notEqual(v.overall, 'PASS');
  assert.ok(v.verdicts.every(x => x.status !== 'PASS'));
});

const timelineRuns = (): RunD[] => [1,2,3].flatMap(round => (['B','A'] as const).map(arm => ({ part: 'D', round, arm,
  commit: arm === 'A' ? 'f7fe08a' : 'b975ffa', complete: true, smoke: false, topics: 10000,
  exitCode: 0, failure: null, postgres: null, postgresLogMarkers: [],
  rows: parseTimeline('TOPIC_PAGE boundary=None n=400 p50_ms=1 p95_ms=10 max_ms=20\n' +
    'TOPIC_PAGE boundary=Some(190000) n=400 p50_ms=1 p95_ms=10 max_ms=20\n' +
    'TOPIC_SEND boundary=None n=20 p50_ms=1 p95_ms=10 max_ms=20\n' +
    'TOPIC_SEND boundary=Some(190000) n=20 p50_ms=1 p95_ms=10 max_ms=20\n') })));

function nightFiles(t: import('node:test').TestContext, aggregate = timelineRuns()) {
  const dir = mkdtempSync(`${tmpdir()}/slice5-report-test-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const n = night('2');
  for (const [file, value] of Object.entries({ metadata: n.metadata, summary: n.summary, results: aggregate }))
    writeFileSync(`${dir}/${file}.json`, JSON.stringify(value));
  const writeRound = (run: RunD, id = `D-${run.round}-${run.arm}`) => {
    const path = `${dir}/runs/${id}`;
    mkdirSync(path, { recursive: true });
    writeFileSync(`${path}/result.json`, JSON.stringify(run));
  };
  for (const run of timelineRuns()) writeRound(run);
  return { dir, writeRound };
}

const failedRound = (run: RunD, cause: 'assertion' | 'infrastructure'): RunD => ({
  ...run, complete: false, topics: NaN, rows: [], exitCode: 101,
  postgres: { Running: false, OOMKilled: true, ExitCode: 137, Health: null },
  failure: { cause, exitCode: 101, signal: null, timedOut: false,
    evidence: [cause === 'assertion' ? 'feasibility gate missed' : 'target test panicked at',
      'test result: FAILED', 'PostgreSQL OOMKilled', 'PostgreSQL stopped'] },
});

for (const field of ['exitCode', 'failure', 'postgres', 'postgresLogMarkers'] as const) {
  test(`review 4: a passing round without ${field} is INVALID`, t => {
    const { dir, writeRound } = nightFiles(t);
    const last = timelineRuns().at(-1)!;
    delete last[field];
    writeRound(last);
    const list = load(dir).partD!.verdicts;
    assert.deepEqual(list.map(v => v.status), ['INVALID']);
    assert.match(list[0].reasons[0], /D-3-A\/result\.json: corrupt/);
  });
}

for (const timedOut of [true, false]) {
  test(`review 5: a passing rerun cannot replace ${timedOut ? 'a mislabeled timeout' : 'unconfirmed infrastructure'}`, t => {
    const last = timelineRuns().at(-1)!;
    const { dir, writeRound } = nightFiles(t);
    const initial = { ...failedRound(last, 'infrastructure'), postgres: null };
    initial.failure!.timedOut = timedOut;
    initial.failure!.evidence = timedOut ? ['runner timeout fired'] : ['terminated by signal'];
    writeRound(initial);
    writeRound(last, 'D-3-A-rerun');
    const list = load(dir).partD!.verdicts;
    assert.deepEqual(list.map(v => v.status), ['INVALID']);
    assert.match(list[0].reasons[0], timedOut ? /A3: timeout \(investigate\)/ : /A3: unknown \(investigate\)/);
    assert.ok(list[0].reasons.includes('D-3-A-rerun: rerun without confirmed infrastructure'));
  });
}

for (const [name, round] of [['D-3-A-copy', 3], ['copied-round', 3], ['D-4-A', 4]] as const) {
  test(`review 6: a confirmed A assertion in ${name} survives the directory error`, t => {
    const { dir, writeRound } = nightFiles(t);
    writeRound(failedRound({ ...timelineRuns().at(-1)!, round }, 'assertion'), name);
    const list = load(dir).partD!.verdicts;
    assert.deepEqual(list.map(v => v.status), ['FAIL']);
    assert.ok(list[0].reasons[0].startsWith(`A${round}: assertion`));
    assert.ok(list[0].reasons.includes(`unexpected Part D run directory ${name}`));
  });
}

test('Part D report preserves the last A assertion when results.json is stale', t => {
  const runs = timelineRuns();
  const { dir, writeRound } = nightFiles(t, runs.slice(0, -1));
  writeRound(failedRound(runs.at(-1)!, 'assertion'));
  const report = render(night('1'), load(dir));
  assert.match(report, /\| D \| timeline \| FAIL \| A3: assertion/);
  assert.match(report, /results\.json disagrees with Part D round files/);
});

for (const damage of ['missing', 'corrupt', 'wrong arm', 'wrong round', 'duplicate'] as const) {
  test(`Part D report rejects a ${damage} round file even with a passing aggregate`, t => {
    const { dir, writeRound } = nightFiles(t);
    const result = `${dir}/runs/D-3-A/result.json`, last = timelineRuns().at(-1)!;
    if (damage === 'missing') rmSync(result);
    if (damage === 'corrupt') writeFileSync(result, '{');
    if (damage === 'wrong arm') writeRound({ ...last, arm: 'B' }, 'D-3-A');
    if (damage === 'wrong round') writeRound({ ...last, round: 2 }, 'D-3-A');
    if (damage === 'duplicate') writeRound(last, 'D-03-A');
    const list = verdicts(night('1'), load(dir)).verdicts.filter(v => v.part === 'D');
    assert.deepEqual(list.map(v => v.status), ['INVALID']);
    assert.ok(list[0].reasons.some(reason => reason.includes(damage === 'duplicate' ? 'D-03-A' : 'D-3-A/result.json')));
  });
}

test('Part D report uses a rerun only to replace confirmed infrastructure', t => {
  const runs = timelineRuns(), last = runs.at(-1)!;
  const { dir, writeRound } = nightFiles(t, runs.slice(0, -1));
  const score = () => verdicts(night('1'), load(dir)).verdicts.filter(v => v.part === 'D');
  writeRound(failedRound(last, 'infrastructure'));
  writeRound(last, 'D-3-A-rerun');
  assert.deepEqual(score().map(v => v.status), ['PASS', 'PASS', 'REPORT ONLY', 'REPORT ONLY']);
  writeRound(failedRound(last, 'assertion'));
  assert.equal(score()[0].status, 'FAIL');
  writeRound(last);
  writeRound(failedRound(last, 'assertion'), 'D-3-A-rerun');
  assert.equal(score()[0].status, 'FAIL');
});
test('summary.failed downgrades actual PASS cells and preserves FAIL', t => {
  const { dir, writeRound } = nightFiles(t);
  mkdirSync(`${dir}/runs/B-many-17-1-B`);
  mkdirSync(`${dir}/runs/C-1M-recent-1-B`);
  const n1 = night('1'), n2 = load(dir);
  assert.ok(verdicts(n1,n2).verdicts.some(v => v.part === 'D' && v.status === 'PASS'));
  n2.summary.failed = true;
  assert.deepEqual(mergeProblems(n1,n2), ['night 2: runner failed']);
  assert.ok(verdicts(n1,n2).verdicts.filter(v => v.part === 'D' && v.cell.startsWith('PAGE')).every(v => v.status === 'INVALID'));
  const runs = timelineRuns();
  for (const r of runs) if (r.arm === 'A') {
    r.rows[0].p95 = 101;
    writeRound(r);
  }
  writeFileSync(`${dir}/results.json`, JSON.stringify(runs));
  const failed = load(dir);
  failed.summary.failed = true;
  assert.ok(verdicts(n1,failed).verdicts.some(v => v.status === 'FAIL'));
});
test('R2 invalid and error counts appear in the report, including missing evidence', () => {
  const n2 = night('2');
  n2.results = [{ part: 'C', cell: '1M-deep', arm: 'A', round: 1, r2: { status: 'REPORT ONLY', invalid: 2, errors: 3, p95: 10 } } as RunC];
  const report = render(night('1'),n2);
  assert.match(report,/invalid 2, errors 3, p95 10/);
  assert.doesNotMatch(report,/green in CI at A/);
  delete (n2.results[0] as RunC).r2;
  assert.match(render(night('1'),n2),/1M-deep A1: NOT EVALUATED; invalid n.a/);
});
test('watched WAL relations include table and TOAST indexes', () => {
  assert.match(watchedRelationsSQL,/SELECT reltoastrelid FROM tables/);
  assert.match(watchedRelationsSQL,/SELECT indexrelid FROM pg_index WHERE indrelid IN \(SELECT oid FROM heaps\)/);
});
test('runner uses drain resource evidence and isolated replay stacks', () => {
  // The runner has CLI side effects; inspect these orchestration boundaries without running it.
  const run = readFileSync(new URL('./run.ts',import.meta.url),'utf8');
  assert.match(run,/samples.window\(r.start, r.start \+ \(plan.seconds \+ partA.drainSeconds\) \* 1000\)/);
  assert.match(run,/for \(const cellName of partC.cells\) \{[\s\S]*?const cell = await withStack/);
  assert.match(run,/reader: counts\(r.result.reader\?\.all\)/);
  assert.match(run,/timelineEnv\(process.env, smoke \? tiny.topics : undefined\)/);
  assert.match(run,/const nonSuccess = closedLoopNonSuccess\(r.result\)/);
  const send = readFileSync(new URL('./send-k6.ts',import.meta.url),'utf8');
  assert.match(send,/export function reader\(\) \{\s+initialize\('reader'\)/);
  assert.match(send,/for \(const window of windows\) for \(const n of names\) counters\[n\].add\(0/);
  assert.match(run,/requireMergedHarness\(smoke, smoke \|\| command\('git'/);
  const replay = readFileSync(new URL('./replay-k6.ts',import.meta.url),'utf8');
  assert.match(replay,/replayPosition\(data.size, recentWindow, limit, depth, Number\(execution.scenario.name.slice\(7\)\), k\)/);
});

test('run-level problems preserve INVESTIGATE for candidate-only saturation', () => {
  const n2 = night('2', { dirty: 'modified' });
  const c: Counts = { attempted: 60000, accepted: 60000, rejected429: 0, rejected503: 0, otherErrors: 0, clientTimeouts: 0, transportErrors: 0, droppedIterations: 0, p95: 5 };
  n2.results = [1,2,3].flatMap(round => (['A','B'] as const).map(arm => ({ part: 'B' as const, cell: 'many-17', round, arm,
    commit: arm === 'A' ? 'f7fe08a' : 'b975ffa', image: arm, settingsHash: 's', fixtureChecksum: 'f', complete: true, smoke: false,
    acceptedPerSecond: 1000, measured: c, nonSuccess: 0, hostCpuMeanPercent: arm === 'A' ? 91 : 50,
    evidence: { samples: 60, maxSampleGapMs: 1000, samplingErrors: 0 } })));
  assert.equal(verdicts(night('1'),n2).verdicts.find(v => v.part === 'B' && v.cell === 'many-17')!.status,'INVESTIGATE');
});

function ubuntuNight(id: 'u1' | 'u2'): ReturnType<typeof load> {
  const config = nights[id];
  return { ...night(id, { parts: [...config.parts], commits: { ...config.commits }, scope: config.scope }), launchProblems: [] };
}

test('Ubuntu merge rejects arm pin, runner validity and finalized launcher problems', () => {
  const u1 = ubuntuNight('u1'), u2 = ubuntuNight('u2');
  assert.deepEqual(mergeProblems(u1, u2), []);
  for (const session of [u1, u2]) session.metadata.commits = { ...session.metadata.commits, A: '0'.repeat(40) };
  u1.launchProblems = ['launcher clock record is unavailable'];
  u2.summary.invalidReasons = ['host boot id changed or is unreadable'];
  delete u2.launchProblems;
  assert.deepEqual(mergeProblems(u1, u2), [
    'night u1: Ubuntu arm pins differ', 'launcher clock record is unavailable',
    'night u2: Ubuntu arm pins differ', 'host boot id changed or is unreadable', 'missing launcher validation',
  ]);
});

function ubuntuResults(t: import('node:test').TestContext, cause: 'assertion' | 'infrastructure') {
  const u1 = ubuntuNight('u1'), u2 = ubuntuNight('u2');
  const { dir, writeRound } = nightFiles(t);
  const runs: RunD[] = timelineRuns().map(run => ({ ...run, commit: nights.u2.commits[run.arm] }));
  const measured: Counts = { attempted: 60_000, accepted: 60_000, rejected429: 0, rejected503: 0, otherErrors: 0,
    clientTimeouts: 0, transportErrors: 0, droppedIterations: 0, p95: 5 };
  u2.results = ['hot-17', 'many-17'].flatMap(cell => runs.map(({ arm, round, commit }): RunB => ({
    part: 'B', cell, arm, round, commit, image: arm, settingsHash: 's', fixtureChecksum: 'f', complete: true, smoke: false,
    acceptedPerSecond: 1000, measured, nonSuccess: 0, hostCpuMeanPercent: cell === 'many-17' && arm === 'A' ? 91 : 50,
    evidence: { samples: 60, maxSampleGapMs: 1000, samplingErrors: 0 },
  })));
  runs[runs.length - 1] = failedRound(runs.at(-1)!, cause);
  for (const run of runs) writeRound(run);
  const save = (path: string, value: unknown) => writeFileSync(path, JSON.stringify(value));
  u2.results.push(...runs);
  save(`${dir}/results.json`, u2.results);
  u2.partD = scorePartDFiles(dir, readResults(dir), rounds, nights.u2.commits);
  return { u1, u2, dir, save };
}

test('clean Ubuntu Arm A assertion reports FAIL and finishes with a successful launcher record', t => {
  const { u1, u2, dir, save } = ubuntuResults(t, 'assertion');
  const pins = nights.u2.commits;
  const exit = finishNight({ output: dir, parts: u2.metadata.parts, plan: { rounds, cellsA: [], cellsB: ['hot-17', 'many-17'] },
    results: u2.results, save, writePartDArtifact: (_, write) => write() },
  { scope: u2.metadata.scope, night: 'u2', smoke: false, ...u2.summary, armCommits: pins, pins });
  assert.equal(exit, 0);

  const launch = launcherArtifacts({ session: 'session-1', job: 'u2', marker: `${dir}/HOST-BUSY` }, dir);
  save(`${dir}/metadata.json`, { ...u2.metadata, launch });
  save(launch.sessionPath, { id: launch.session, outcome: 'done', hostBusy: 'released', jobs: [
    { name: launch.job, exit, out: dir, thermalSampleSeconds: 5, workloadLabel: workloadLabelValue, confirmations: { airflow: { quote: 'airflow' } } },
  ] });
  save(launch.clockEvents, { launchSession: launch.session, cursor: 'cursor', ok: true, events: [], unparsed: 0 });
  save(launch.hostAfter, { launchSession: launch.session, platform: 'linux', logicalCpus: cpus796.length,
    governors: { performance: cpus796 }, powerProfile: 'performance', platformProfile: 'performance',
    boost: '0', policyBoost: { 0: cpus796 }, ac: [{ online: true }], snapHold: 'absent',
    updateUnits: [...updateUnits, ...timerServices].map(unit => ({ unit, enabled: 'disabled', active: 'inactive' })),
    sleepUnits: sleepUnits.map(unit => ({ unit, enabled: 'masked', active: 'inactive' })),
  });
  const finalized = load(dir);
  assert.equal(finalized.summary.failed, false);
  assert.deepEqual(finalized.launchProblems, []);
  const result = verdicts(u1, finalized);
  assert.equal(result.overall, 'FAIL');
  assert.deepEqual(result.problems, []);
  assert.equal(result.verdicts.find(v => v.cell === 'hot-17' && v.part === 'B')?.status, 'PASS');
  assert.equal(result.verdicts.find(v => v.cell === 'many-17' && v.part === 'B')?.status, 'INVESTIGATE');
  const markdown = render(u1, finalized);
  assert.match(markdown, /\| D \| timeline \| FAIL \| A3: assertion/);
  assert.doesNotMatch(markdown, /results\.json disagrees/);
});

const validityCases: [string, (n: ReturnType<typeof load>) => void][] = [
  ['launcher', n => { n.launchProblems = ['launcher session did not complete under the registered settings']; }],
  ['host', n => { n.summary.invalidReasons = ['host boot id changed or is unreadable']; }],
  ['cpuset', n => { n.summary.invalidReasons = ['container cgroup or process cpuset mismatch']; }],
  ['clock', n => { n.launchProblems = ['launcher clock record is unavailable']; }],
  ['hard timeout', n => { n.summary.invalidReasons = ['session exceeded the hard timeout']; }],
  ['metadata', n => { n.metadata.settingsHash = 'wrong'; }],
  ['cleanup', n => { n.summary.cleanupErrors = ['compose cleanup failed']; }],
  ['interruption', n => { n.summary.interrupted = 'interrupted'; }],
  ['arm pin', n => { n.metadata.commits.A = '0'.repeat(40); }],
  ['setup-failure stop', n => { n.summary.faults = ['C-1-B: setup-failure: seed']; }],
  ['result-failure stop', n => { n.summary.faults = ['C-1-B: result-failure: generator failed']; }],
];

for (const [name, introduceProblem] of validityCases) {
  test(`an Ubuntu ${name} problem in either night invalidates every verdict`, t => {
    for (const index of [0, 1]) {
      const { u1, u2 } = ubuntuResults(t, 'assertion');
      const clean = verdicts(u1, u2);
      for (const status of ['PASS', 'FAIL', 'INVESTIGATE'])
        assert.ok(clean.verdicts.some(v => v.status === status), status);
      introduceProblem([u1, u2][index]);
      const result = verdicts(u1, u2);
      assert.ok(result.problems.length);
      assert.equal(result.overall, 'INVALID');
      assert.deepEqual(result.verdicts.map(v => [v.status, v.metrics]), clean.verdicts.map(() => ['INVALID', []]));
    }
  });
}

test('an Ubuntu non-assertion Part D failure invalidates the merged report', t => {
  const { u1, u2 } = ubuntuResults(t, 'infrastructure');
  const result = verdicts(u1, u2);
  assert.equal(result.overall, 'INVALID');
  assert.ok(result.verdicts.length && result.verdicts.every(v => v.status === 'INVALID' && v.metrics.length === 0));
  assert.deepEqual(result.problems, ['night u2: Part D stopped or its round files are invalid']);
});
