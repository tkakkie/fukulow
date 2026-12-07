import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { appEvidence, cgroupSample, dbEvidence, k6CeilingWarnings, k6Evidence, parseDbSample, parseStatements,
  readTimingProblems, requiredReadPhases, sendTimingProblems, statementGroup, statementGroupSql,
  steadyChannelListTimings, steadyCpuUsage, steadyRequestRates } from './diagnostic-evidence.ts';
import { attributionLabel, diagnosticCommit, diagnosticSelection, diagnosticTargets, f2PairArm, f2PairBaseline, readSampleEnvironment, remainingArmsSkipped,
  rejectDiagnosticImage, sendRateEnvironment, splitPoolBaseline, splitPoolCandidate, splitPoolConfirmation, targetSendRate } from './diagnostic-mode.ts';
import { judge } from './judge.ts';
import { plan, type Step } from './plan.ts';

test('diagnostic selection retains the formal Part D fixture and order for the chosen round', () => {
  const selection = diagnosticSelection({ diagnostic: true, sizes: '100,1000', round: '2' })!;
  assert.deepEqual(selection.plan, { ...plan(false), mode: 'DIAGNOSTIC' });
  assert.deepEqual(selection.steps.map(({ part, size, round, arm }) => [part, size, round, arm]),
    [['D', 100, 2, 'move'], ['D', 100, 2, 'baseline'], ['D', 1000, 2, 'move'], ['D', 1000, 2, 'baseline']]);
  assert.deepEqual(diagnosticSelection({ diagnostic: true })!.steps.map(s => [s.size, s.round, s.arm]),
    [[100, 1, 'baseline'], [100, 1, 'move']]);
  const smoke = diagnosticSelection({ diagnostic: true, smoke: true })!;
  assert.equal(smoke.plan.seconds, 3);
  assert.equal(attributionLabel(smoke.readLanes, smoke.plan), undefined);
  assert.deepEqual(sendRateEnvironment(smoke.plan), []);
  assert.deepEqual(smoke.steps.map(s => [s.part, s.size, s.arm]), [['D', 2, 'baseline'], ['D', 2, 'move']]);
});

test('diagnostic options, image, plan and evidence cannot enter the formal judge path', () => {
  assert.equal(diagnosticSelection({ smoke: true }), undefined);
  assert.throws(() => diagnosticSelection({ sizes: '100' }), /require --diagnostic/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, sizes: '1' }), /Use --sizes/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, round: '4' }), /Use --sizes/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, smoke: true, round: '1' }), /fixed small fixture/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, image: 'test' }), /builds its own/);
  assert.throws(() => rejectDiagnosticImage('true'), /require --diagnostic/);
  assert.doesNotThrow(() => rejectDiagnosticImage(null));
  assert.throws(() => judge(diagnosticSelection({ diagnostic: true })!.plan, [], true), /refuses DIAGNOSTIC/);
  const step: Step = { part: 'D', arm: 'baseline', size: 100, round: 1 };
  const row = { ...step, attempts: [], mode: 'DIAGNOSTIC' };
  assert.throws(() => judge(plan(false), [row], true), /refuses DIAGNOSTIC/);
  const measurement = { mode: 'DIAGNOSTIC', lanes: {} };
  assert.throws(() => judge(plan(false), [{ ...step, attempts: [{ measurement }] }], true), /refuses DIAGNOSTIC/);
});

test('cgroup parser preserves zero throttles and treats missing memory as missing evidence', () => {
  const raw = 'usage_usec 789\nuser_usec 100\nnr_throttled 0\nthrottled_usec 0\nmemory.current 1024\n';
  assert.deepEqual(cgroupSample(raw), { usage_usec: 789, nr_throttled: 0, throttled_usec: 0, memoryBytes: 1024 });
  assert.equal(cgroupSample(raw.replace('memory.current', 'memory.peak')), null);
  assert.equal(cgroupSample(raw.replace('nr_throttled 0', 'nr_throttled -1')), null);
});

const diagnosticRoutes = {
  send: ['POST', '/api/v1/orgs/{org}/channels/{id}/messages'],
  move: ['POST', '/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/move'],
  channels: ['GET', '/api/v1/orgs/{org}/channels'],
  topics: ['GET', '/api/v1/orgs/{org}/channels/{id}/topics'],
} as const;

function terminalEvent(lane: keyof typeof diagnosticRoutes, reason: string, organization?: string) {
  const [method, route] = diagnosticRoutes[lane];
  const scenario = lane === 'topics' ? 'topic0' : lane;
  const cancelled = reason === 'handler_dropped';
  return JSON.stringify({
    timestamp: '2026-11-20T00:00:01Z',
    fields: cancelled ? { event: 'move_diag_cancelled', reason } : { event: 'http_completed' },
    span: { method, route, diagnostic_id: `D-100-r1-move-${scenario}-0`, diagnostic_organization: organization,
      ...(cancelled ? {} : { status: 503, diagnostic_reason: reason }) },
  });
}

test('server parsing aggregates timing and 503 causes by lane and retains only allowed fields', () => {
  const event = (fields: object) => JSON.stringify({ timestamp: '2026-11-20T00:00:01Z', fields: { ...fields, unrelated: 'discard' } });
  const timing = (us: number, interrupted = false) =>
    event({ event: 'move_diag_timing', lane: 'send', phase: 'channel_admission_wait', us, interrupted });
  const app = appEvidence([timing(12), timing(5), timing(1000, true),
    terminalEvent('move', 'channel_queue_full'),
    terminalEvent('send', 'limiter_pending_cap'),
    terminalEvent('send', 'not-a-known-reason'),
    terminalEvent('send', 'handler_dropped'), 'unrelated line'].join('\n'));
  assert.deepEqual(app.byLane.send.phasesUs.channel_admission_wait, { count: 2, p50: 5, p95: 12, p99: 12, max: 12, interrupted: 1 });
  assert.equal(app.byLane.move.reasons.channel_queue_full, 1);
  assert.equal(app.byLane.send.reasons.limiter_pending_cap, 1);
  assert.equal(app.unavailable.length, 2);
  assert.equal(app.invalidLines, 1);
  assert.deepEqual(app.requests.at(-1), { id: 'D-100-r1-move-send-0', lane: 'send', at: Date.parse('2026-11-20T00:00:01Z'),
    status: 0, reason: 'handler_dropped' });
  assert.doesNotMatch(JSON.stringify(app), /discard/);
});

const sendTiming = (request_id: number, phase: string, us: number, send_children?: number, interrupted = false) =>
  JSON.stringify({ timestamp: '2026-11-20T00:00:01Z',
    fields: { event: 'move_diag_timing', lane: 'send', phase, us, interrupted, request_id, send_children } });

test('send residuals pair interleaved requests and subtract each inclusive phase once', () => {
  const app = appEvidence([
    sendTiming(0, 'pool_acquire', 5), sendTiming(0, 'write_pool_acquire', 10),
    sendTiming(32, 'send_begin_sql', 15), sendTiming(0, 'send_access_channel_sql', 20),
    sendTiming(0, 'send_access_members_sql', 20), sendTiming(0, 'send_access_grants_sql', 10),
    sendTiming(0, 'send_access_sql', 70), sendTiming(32, 'send_message_insert_sql', 25),
    sendTiming(32, 'admitted_work', 200, 2), sendTiming(0, 'admitted_work', 100, 5),
    sendTiming(64, 'send_begin_sql', 20, undefined, true), sendTiming(64, 'admitted_work', 30, 0, true),
  ].join('\n'));
  assert.deepEqual(app.byLane.send.phasesUs.send_unattributed,
    { count: 2, p50: 20, p95: 160, p99: 160, max: 160, incomplete: 0, interrupted: 1 });
  assert.deepEqual(sendTimingProblems(app), ['send admitted-work breakdown']);
});

test('a missing send child is excluded from residuals and counted as incomplete', () => {
  const app = appEvidence([
    sendTiming(0, 'send_access_sql', 70), sendTiming(0, 'admitted_work', 100, 2),
    sendTiming(32, 'send_begin_sql', 15), sendTiming(32, 'admitted_work', 150, 1),
  ].join('\n'));
  const residual = app.byLane.send.phasesUs.send_unattributed;
  assert.equal(residual.count, 1);
  assert.equal(residual.p50, 135);
  assert.equal(residual.incomplete, 1);
  assert.deepEqual(sendTimingProblems(app), ['send admitted-work breakdown']);
  assert.deepEqual(sendTimingProblems(appEvidence('')), ['send admitted-work breakdown']);
});

const completeSends = (count: number) => Array.from({ length: count }, (_, i) => [
  sendTiming(i + 100, 'send_begin_sql', 15), sendTiming(i + 100, 'admitted_work', 150, 1),
]).flat();

test('the send timing gate allows exactly 1% incomplete and rejects just over 1%', () => {
  const incomplete = sendTiming(0, 'admitted_work', 100, 2);
  const onePercent = appEvidence([...completeSends(99), incomplete].join('\n'));
  assert.equal(onePercent.byLane.send.phasesUs.send_unattributed.incomplete, 1);
  assert.deepEqual(sendTimingProblems(onePercent), []);
  const overOnePercent = appEvidence([...completeSends(98), incomplete].join('\n'));
  assert.deepEqual(sendTimingProblems(overOnePercent), ['send admitted-work breakdown']);
});

test('the send timing gate counts interrupted parents and child-only requests', () => {
  const interrupted = Array.from({ length: 49 }, (_, i) => sendTiming(i, 'admitted_work', 30, 0, true));
  const childOnly = Array.from({ length: 49 }, (_, i) => [
    sendTiming(i + 49, 'send_begin_sql', 10), sendTiming(i + 49, 'send_visibility_sql', 10),
  ]).flat();
  const app = appEvidence([...completeSends(1), ...interrupted, ...childOnly, sendTiming(98, 'pool_acquire', 5)].join('\n'));
  const residual = app.byLane.send.phasesUs.send_unattributed;
  assert.equal(residual.count, 1);
  assert.equal(residual.interrupted, 99);
  assert.equal(residual.incomplete, 0);
  assert.deepEqual(sendTimingProblems(app), ['send admitted-work breakdown']);
});

test('duplicate children, children longer than the parent and missing ids are incomplete', () => {
  const app = appEvidence([
    sendTiming(0, 'send_begin_sql', 10), sendTiming(0, 'send_begin_sql', 10), sendTiming(0, 'admitted_work', 100, 2),
    sendTiming(1, 'send_begin_sql', 150), sendTiming(1, 'admitted_work', 100, 1),
    sendTiming(3, 'send_begin_sql', 10), sendTiming(3, 'admitted_work', 50, 1),
    JSON.stringify({ timestamp: '2026-11-20T00:00:01Z', fields: { event: 'move_diag_timing', lane: 'send', phase: 'send_begin_sql', us: 5, interrupted: false } }),
  ].join('\n'));
  const residual = app.byLane.send.phasesUs.send_unattributed;
  assert.equal(residual.count, 1);
  assert.equal(residual.p50, 40);
  assert.equal(residual.incomplete, 3);
});

test('every send hook in the diagnostic patch is included in the parser and child count', () => {
  const patch = readFileSync(new URL('./diagnostic-d655a3a.patch', import.meta.url), 'utf8');
  const added = patch.split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1)).join('\n');
  const shared = ['write_pool_acquire', 'send_access_sql', 'channel_advisory_sql', 'commit_sql'];
  const phases = [...shared, ...Array.from(added.matchAll(/::send_(?:timed|sync)\(\s*"(send_[a-z_]+)"/g), match => match[1])];
  for (const phase of shared) assert.ok(added.includes(`"${phase}"`), phase);
  assert.ok(phases.includes('send_search_terms_sql'));
  const app = appEvidence([
    ...phases.map(phase => sendTiming(0, phase, 1)), sendTiming(0, 'admitted_work', 100, phases.length),
  ].join('\n'));
  for (const phase of phases) assert.equal(app.byLane.send.phasesUs[phase]?.count, 1, phase);
  assert.equal(app.byLane.send.phasesUs.send_unattributed.p50, 56);
  assert.deepEqual(sendTimingProblems(app), []);
});

test('k6 parser pairs VU gauges and uses full iterations to reconstruct write occupancy at drops', async () => {
  const point = (metric: string, sec: string, value: number, tags: object = {}) =>
    JSON.stringify({ type: 'Point', metric, data: { time: '2026-11-20T00:00:' + sec + 'Z', value, tags } });
  async function* lines() {
    yield point('iteration_duration', '02.500', 1000, { scenario: 'send' });
    yield point('dropped_iterations', '02.000001', 1, { scenario: 'send' });
    yield point('vus_max', '02', 800);
    yield point('vus', '02', 500);
    yield point('dropped_iterations', '02.500', 1, { scenario: 'send' });
    yield point('http_reqs', '02', 1, { scenario: 'move', status: '503', other: 'discard' });
    yield point('dropped_iterations', '03', 1, { scenario: 'topic0' });
    yield point('dropped_iterations', '03', 1, { scenario: 'unknown' });
  }
  const evidence = await k6Evidence(lines());
  assert.deepEqual(evidence.vus, [{ at: Date.parse('2026-11-20T00:00:02Z'), active: 500, allocated: 800 }]);
  assert.deepEqual(evidence.drops.map(d => [d.scenario, d.reconstructedWriteIterationsInFlight]), [['send', 1], ['send', 0], ['topic0', null]]);
  assert.equal(evidence.completed503.move, 1);
  assert.doesNotMatch(JSON.stringify(evidence), /discard/);
  assert.deepEqual(k6CeilingWarnings('time="2026-11-20T00:00:02Z" level=warning msg="Insufficient VUs, reached 2000 active VUs and cannot initialize more" executor=constant-arrival-rate scenario=send'),
    [{ scenario: 'send', at: Date.parse('2026-11-20T00:00:02Z'), maxVUs: 2000 }]);
});

test('k6 dispatch evidence retains count and time bounds outside the integrity stream', async () => {
  const point = (time: string, scenario: string, value = 1) => JSON.stringify({
    type: 'Point', metric: 'move_request_dispatch',
    data: { time, value, tags: { scenario, diagnostic_id: `D-100-r1-baseline-${scenario}-${time === first ? 0 : 1}` } },
  });
  const first = '2026-11-20T00:00:00.001Z', last = '2026-11-20T00:00:20.002Z';
  async function* lines() {
    yield point(last, 'channels');
    yield point(first, 'channels');
    yield point(first, 'reader');
    yield point(first, 'unknown');
    yield point('bad timestamp', 'channels');
    yield point(first, 'channels', 2);
    yield '{"metric":"move_request_dispatch",';
  }
  const evidence = await k6Evidence(lines());
  assert.deepEqual(evidence.dispatches, {
    channels: { count: 2, firstMs: Date.parse(first), lastMs: Date.parse(last) },
    reader: { count: 1, firstMs: Date.parse(first), lastMs: Date.parse(first) },
  });
  assert.equal(evidence.requestDispatches.length, 3);
  assert.equal(evidence.invalidRequests, 4);
  assert.deepEqual(evidence.stream, { series: {}, invalidPoints: 0, latencies: {} });
});

test('k6 Move outcomes require diagnostic Move tags', async () => {
  const operationId = '00000000-0000-4000-8000-000000000001';
  const destinationTopicId = '00000000-0000-4000-8000-000000000002';
  const moveTags = { move_operation_id: operationId, move_accepted: 'true' };
  async function* lines() {
    for (const [i, tags] of [{}, moveTags, { ...moveTags, move_destination_topic_id: destinationTopicId }].entries()) {
      yield JSON.stringify({ type: 'Point', metric: 'move_request_outcome_ms', data: {
        time: '2026-11-20T00:00:01Z', value: 1,
        tags: { scenario: 'move', diagnostic_id: `D-100-r1-move-move-${i}`, status: '200', terminal: 'response', ...tags },
      } });
    }
  }
  const evidence = await k6Evidence(lines());
  assert.equal(evidence.invalidRequests, 2);
  assert.deepEqual(evidence.requestOutcomes.map(row => row.move), [
    undefined, undefined, { operationId, accepted: true, destinationTopicId },
  ]);
});

test('PostgreSQL aggregation keeps query IDs precise and leaves sampling gaps unweighted', () => {
  const id = '-9223372036854775808';
  const waits = [{ id, type: 'Lock', event: 'advisory', count: 2 }, { id, type: 'IO', event: 'WALSync', count: 1 }];
  const sample = (at: number, rows = waits) => parseDbSample(JSON.stringify({ at, waits: rows }));
  const stats = parseStatements(JSON.stringify({ id, group: 'channel_advisory_write', calls: 3, execMs: 250, ignored: 'discard' }));
  const evidence = dbEvidence([sample(100), sample(200), sample(700, [])], stats);
  assert.equal(evidence.coveredMs, 100);
  assert.deepEqual(evidence.waits.map(row => [row.event, row.observations, row.estimatedBackendMs]), [['advisory', 4, 200], ['WALSync', 2, 100]]);
  assert.deepEqual(evidence.statements[0], { queryId: id, group: 'channel_advisory_write', calls: 3,
    execMs: 250, estimatedLockMs: 200, estimatedExecExcludingLockMs: 50 });
  assert.equal(dbEvidence([sample(100), sample(200)], [{ ...stats[0], execMs: 50 }]).statements[0].estimatedExecExcludingLockMs, null);
  assert.equal(dbEvidence([], stats).statements[0].estimatedExecExcludingLockMs, null);
  assert.throws(() => parseStatements(JSON.stringify({ id: 10, group: 'other', calls: 3, execMs: 4 })), /Invalid PostgreSQL statement/);
});

const mainCommit = 'd655a3ad2795530c4a18587b7c589e58180d6ffb';

test('diagnostic commit and read lanes are pinned choices recorded with the selection', () => {
  const pinned = diagnosticSelection({ diagnostic: true })!;
  assert.deepEqual([pinned.commit, pinned.patch, pinned.readTimingSampleEvery, pinned.readLanes],
    [diagnosticCommit, 'load/move/diagnostic.patch', null, 'all']);
  const main = diagnosticSelection({ diagnostic: true, commit: mainCommit, 'read-lanes': 'topics' })!;
  assert.deepEqual([main.commit, main.patch, main.readTimingSampleEvery, main.readLanes],
    [mainCommit, 'load/move/diagnostic-d655a3a.patch', 8, 'topics']);
  assert.equal(main.sendBreakdown, true);
  assert.equal(pinned.sendBreakdown, undefined);
  assert.deepEqual(main.steps, pinned.steps);
  assert.equal(diagnosticSelection({ diagnostic: true, smoke: true, commit: mainCommit })!.readTimingSampleEvery, 1);
  assert.equal(diagnosticSelection({ diagnostic: true, smoke: true })!.readTimingSampleEvery, null);
  assert.deepEqual(readSampleEnvironment(8), { FUKULOW_MOVE_DIAG_READ_EVERY: '8' });
  assert.equal(readSampleEnvironment(null), undefined);
  for (const invalid of [0, -1, 1.5, 1025, Number.NaN]) assert.throws(() => readSampleEnvironment(invalid), /Invalid DIAGNOSTIC read sample/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, commit: 'a'.repeat(40) }), /pinned Part D commit/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, commit: mainCommit.slice(0, 7) }), /pinned Part D commit/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, 'read-lanes': 'reader' }), /--read-lanes all/);
  assert.throws(() => diagnosticSelection({ 'read-lanes': 'all' }), /require --diagnostic/);
  assert.equal(attributionLabel('all'), undefined);
  assert.match(attributionLabel('channels')!, /^ATTRIBUTION RUN .*channels only.*not the Part D Done-when load$/);
});

test('the #783 D0 pair uses the d655a3a target unchanged in both arms', () => {
  const pair = ['9cb1f78c938b72657fe91177f43ca34f65015857', '4e4b4b8b4d6c65446231c9e439950d2dde7d604e'];
  const main = diagnosticSelection({ diagnostic: true, commit: mainCommit })!;
  for (const commit of pair) {
    assert.deepEqual(diagnosticTargets[commit], diagnosticTargets[mainCommit]);
    const selected = diagnosticSelection({ diagnostic: true, commit })!;
    assert.deepEqual({ ...selected, commit: mainCommit }, main);
  }
});

test('the #519 pair selects the same current read-lane patch for both app commits', () => {
  const selections = [f2PairBaseline, f2PairArm].map(commit => diagnosticSelection({ diagnostic: true, commit, 'read-lanes': 'all' })!);
  for (const selection of selections) {
    assert.equal(selection.patch, 'load/move/diagnostic-c9eb42a7.patch');
    assert.equal(selection.readTimingSampleEvery, 8);
    assert.equal(selection.sendBreakdown, true);
    assert.equal(selection.sendRate, 250);
    assert.deepEqual(selection.steps, selections[0].steps);
  }
});

test('steady CPU interpolates usage at the request-rate window boundaries', () => {
  const window = { start: 500, end: 2500 };
  const samples = [0, 1, 2, 3, 4].map(i => ({ at: i * 1000, usageUsec: [0, 100_000, 500_000, 800_000, 2_000_000][i] }));
  assert.deepEqual(steadyCpuUsage(samples, window), { usageUsec: 600_000, meanCores: 0.3, samples: 4,
    startBracketMs: [0, 1000], endBracketMs: [2000, 3000] });
  assert.equal(steadyCpuUsage(samples.slice(1), window), null);
  assert.equal(steadyCpuUsage(samples.slice(0, 3), window), null);
  assert.equal(steadyCpuUsage(samples.toSpliced(2, 1, { at: 2000, usageUsec: 1 }), window), null);
  const dispatches = [499, 500, 1700, 2500].map((at, i) => ({ at, id: String(i), scenario: 'send' as const }));
  const outcomes = [550, 2000, 2600, 2700].map((at, i) =>
    ({ ...dispatches[i], at, status: 201, terminal: 'response' as const, durationMs: at - dispatches[i].at }));
  assert.deepEqual(steadyRequestRates(window, dispatches, outcomes),
    { send: { dispatched: 2, completed: 2, dispatchPerSecond: 1, completionPerSecond: 1 } });
});

test('the main patch ports every hook of the pinned patch and adds the read-lane phases', () => {
  const hooks = (file: string) => new Set([...readFileSync(new URL('../../' + file, import.meta.url), 'utf8')
    .split('\n').filter(line => line.startsWith('+')).map(line => line.slice(1)).join('\n')
    .matchAll(/(?:timed|send_sync|rejection|channel_checkout|Timer::start)\(\s*"(\w+)"|Some\("(\w+)"\)|"(before_admission)"|phase:\s*"(\w+)"/g)]
    .map(match => match[1] ?? match[2] ?? match[3] ?? match[4]));
  const pinned = hooks(diagnosticTargets[diagnosticCommit].patch);
  const main = hooks(diagnosticTargets[mainCommit].patch);
  assert.ok(pinned.size >= 20);
  assert.deepEqual([...pinned].filter(hook => !main.has(hook)), []);
  for (const phase of ['topic_visible_scoped', 'topic_dm_check', 'topic_barrier', 'topic_page_tx', 'topic_page_sql',
    'channel_list_total', 'channel_visible_sql', 'channel_history_sql', 'channel_counts_sql', 'watermark_channel_timeout'])
    assert.ok(main.has(phase), phase);
  const pair = hooks(diagnosticTargets[f2PairBaseline].patch);
  // The F2 target uses pre-admission Mention extraction, omits DM member preparation timing, and has no send-time Channel log write.
  const legacy = new Set(['send_mention_extract', 'send_dm_prepare_members', 'send_channel_log_sql']);
  for (const hook of main) {
    if (!legacy.has(hook)) assert.ok(pair.has(hook), hook);
  }
  for (const phase of ['channel_list_auth_hold', 'channel_list_data_hold', 'send_preparation_mention_extract'])
    assert.ok(pair.has(phase), phase);
  for (const commit of [splitPoolBaseline, splitPoolCandidate]) {
    const port = hooks(diagnosticTargets[commit].patch);
    assert.deepEqual([...pair].filter(hook => !port.has(hook)), [], commit);
  }
  assert.deepEqual(hooks(diagnosticTargets[splitPoolConfirmation].patch), hooks(diagnosticTargets[splitPoolCandidate].patch));
});

test('the #1321 patches apply to their detached app revisions', () => {
  const repo = fileURLToPath(new URL('../..', import.meta.url));
  const scratch = mkdtempSync(join(tmpdir(), 'move-diagnostic-patches-'));
  const worktree = join(scratch, 'app');
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: 'pipe' });
  try {
    for (const [commit, splitPools, name] of [
      [splitPoolBaseline, false, '59eb6c8e'], [splitPoolCandidate, true, '2c92fb79'],
      [splitPoolConfirmation, true, '9ac7dc22'],
    ] as const) {
      const selection = diagnosticSelection({ diagnostic: true, commit })!;
      assert.equal(selection.patch, `load/move/diagnostic-${name}.patch`);
      assert.equal(selection.splitPools, splitPools);
      assert.equal(selection.readTimingSampleEvery, 8);
      assert.equal(selection.sendBreakdown, true);
      git('worktree', 'add', '--detach', worktree, commit);
      try {
        git('-C', worktree, 'apply', '--check', '--whitespace=error', join(repo, selection.patch));
      } finally {
        git('worktree', 'remove', worktree);
      }
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

const organizations = { partD: '00000000-0000-4000-8000-00000000000d', reader: '00000000-0000-4000-8000-00000000000e' };
const diagEvent = (fields: object) => JSON.stringify({ timestamp: '2026-11-20T00:00:01Z', fields });
const diagTiming = (lane: string, phase: string, us: number, organization = '', interrupted = false) =>
  diagEvent({ event: 'move_diag_timing', lane, organization, phase, us, interrupted });

test('checkout hold means use separate samples for Auth, data and the second Organization', () => {
  const app = appEvidence([
    diagTiming('channels', 'channel_list_auth_hold', 10, organizations.partD),
    diagTiming('channels', 'channel_list_auth_hold', 40, organizations.partD),
    diagTiming('channels', 'channel_list_data_hold', 100, organizations.partD),
    diagTiming('channels', 'channel_counts_sql', 80, organizations.partD),
    diagTiming('channels', 'channel_list_auth_hold', 30, organizations.reader),
  ].join('\n'), organizations);
  assert.equal(app.byLane.channels.phasesUs.channel_list_auth_hold.mean, 25);
  assert.equal(app.byLane.channels.phasesUs.channel_list_data_hold.mean, 100);
  assert.equal(app.byLane.channels.phasesUs.channel_counts_sql.p50, 80);
  assert.equal(app.byLane.reader.phasesUs.channel_list_auth_hold.mean, 30);
  assert.equal(app.invalidLines, 0);
});

test('steady Channel-list timings exclude startup and drain for both Organizations', () => {
  const start = Date.parse('2026-11-20T00:00:01Z'), end = start + 60_000;
  const phases = ['channel_list_auth_hold', 'channel_list_data_hold', 'channel_counts_sql'];
  const log = Object.values(organizations).flatMap((organization, lane) => phases.flatMap((phase, i) => {
    const us = 10 * (i + 1) + 100 * lane;
    return [[start - 1, 1], [start, us], [end - 1, us + 2], [end, 1], [end + 1, 1]]
      .map(([at, duration]) => JSON.stringify({ timestamp: new Date(at).toISOString(),
        fields: { event: 'move_diag_timing', lane: 'channels', phase, organization, us: duration, interrupted: false } }));
  }));
  const app = appEvidence(log.join('\n'), organizations, { start: start - 1, end: end + 1000 });
  const steady = steadyChannelListTimings({ start, end }, app.timing);
  for (const [i, lane] of (['channels', 'reader'] as const).entries()) {
    assert.deepEqual(phases.map(phase => app.byLane[lane].phasesUs[phase].count), [5, 5, 5]);
    assert.deepEqual(phases.map(phase => steady[lane][phase].count), [2, 2, 2]);
    assert.equal(steady[lane].channel_list_auth_hold.mean, 11 + 100 * i);
    assert.equal(steady[lane].channel_list_data_hold.mean, 21 + 100 * i);
    assert.equal(steady[lane].channel_counts_sql.p50, 30 + 100 * i);
    assert.equal(steady[lane].channel_counts_sql.p95, 32 + 100 * i);
  }
});

test('server parsing keeps Part D read lanes apart from the write-lane 503 accounting', () => {
  const app = appEvidence([diagTiming('topics', 'topic_page_sql', 40), diagTiming('topics', 'topic_barrier', 7),
    diagTiming('topics', 'channel_advisory_sql', 3), diagTiming('channels', 'channel_counts_sql', 9, organizations.partD),
    diagTiming('channels', 'not_a_phase', 1, organizations.partD), diagTiming('reader', 'channel_list_total', 1),
    terminalEvent('topics', 'watermark_channel_timeout'),
    terminalEvent('send', 'channel_queue_full')].join('\n'), organizations);
  assert.equal(app.byLane.topics.phasesUs.topic_page_sql.p50, 40);
  assert.equal(app.byLane.topics.phasesUs.channel_advisory_sql.count, 1);
  assert.deepEqual(Object.keys(app.byLane.channels.phasesUs), ['channel_counts_sql']);
  assert.deepEqual(Object.keys(app.byLane.reader.phasesUs), []);
  assert.equal(app.byLane.topics.reasons.watermark_channel_timeout, 1);
  assert.equal(app.timing.length, 4);
  assert.deepEqual([app.unavailable.length, app.writeUnavailable], [2, 1]);
});

test('Channel-list events are attributed by Organization and never mix the reader into the Part D lane', () => {
  const app = appEvidence([diagTiming('channels', 'channel_list_total', 5, organizations.reader),
    diagTiming('channels', 'channel_list_total', 6, organizations.partD),
    diagTiming('channels', 'channel_list_total', 7), diagTiming('channels', 'channel_list_total', 8, 'not-a-fixture-org'),
    terminalEvent('channels', 'unclassified', organizations.reader)].join('\n'), organizations);
  assert.deepEqual([app.byLane.channels.phasesUs.channel_list_total.max, app.byLane.reader.phasesUs.channel_list_total.max], [6, 5]);
  assert.equal(app.byLane.reader.reasons.unclassified, 1);
  assert.equal(app.timing.length, 2);
  assert.doesNotMatch(JSON.stringify(app), /0000-4000/);
  assert.equal(appEvidence(diagTiming('channels', 'channel_list_total', 6, organizations.partD)).timing.length, 0);
});

test('read-lane completeness requires finished samples for every phase of each enabled lane', () => {
  const lines = (lane: string, organization = '', interrupted = false, skip = '') =>
    requiredReadPhases[lane as keyof typeof requiredReadPhases].filter(phase => phase !== skip)
      .map(phase => diagTiming(lane, phase, 4, organization, interrupted));
  const complete = [...lines('channels', organizations.partD), ...lines('topics')];
  assert.deepEqual(readTimingProblems(appEvidence(complete.join('\n'), organizations).byLane, 'all'), []);
  const check = (log: string[], readLanes = 'all') => readTimingProblems(appEvidence(log.join('\n'), organizations).byLane, readLanes);
  assert.deepEqual(check([...lines('channels', organizations.partD), ...lines('topics', '', true)]),
    ['Topic-list timings (topic_visible_scoped, topic_dm_check, topic_barrier, topic_page_tx, topic_page_sql)']);
  assert.deepEqual(check([...lines('channels', organizations.partD, false, 'channel_counts_sql'), ...lines('topics')]),
    ['Channel-list timings (channel_counts_sql)']);
  assert.deepEqual(check([...lines('channels', organizations.reader), ...lines('topics')]),
    ['Channel-list timings (channel_list_total, channel_visible_sql, channel_history_sql, channel_counts_sql)']);
  assert.deepEqual(check(lines('topics'), 'topics'), []);
  assert.deepEqual(check(lines('channels', organizations.partD), 'channels'), []);
  assert.equal(check(lines('channels', organizations.partD), 'topics').length, 1);
  assert.equal(readTimingProblems(undefined, 'all').length, 2);
});

test('statement groups keep the write groups first and identify the Part D read statements', () => {
  assert.ok(statementGroupSql().startsWith(`CASE WHEN query LIKE '%pg_advisory_xact_lock_shared(%' THEN 'channel_advisory_read'
  WHEN query LIKE '%pg_advisory_xact_lock(%' THEN 'channel_advisory_write'
  WHEN query LIKE '%UPDATE messages SET topic_id=%' THEN 'move_update'
  WHEN query LIKE '%UNION ALL (SELECT id, reply_to_id, seq, version, sender, topic_id FROM messages%' THEN 'move_chain_lookup'
  WHEN query LIKE 'INSERT INTO messages %' THEN 'send_insert'
  WHEN query ~* 'FOR (NO KEY UPDATE|KEY SHARE|UPDATE|SHARE)' THEN 'row_lock_sql'
  WHEN `));
  assert.match(statementGroupSql(), / ELSE 'other' END$/);
  const cases: [string, string][] = [
    ['\nWITH unread_topics AS MATERIALIZED (\n    SELECT t.organization_id FROM topics t WHERE t.channel_id = ANY($4)\n) SELECT c.channel_id', 'channel_list_counts'],
    ["SELECT c.id FROM (x) u LEFT JOIN channels c ON c.organization_id = $2 AND (c.kind=$5 AND ($6::bool IS NULL OR (c.archived_at IS NOT NULL)=$6)) AND (v)", 'channel_list_visible'],
    ['SELECT visible FROM (SELECT u.id, u.membership_revision, EXISTS (SELECT $1 FROM channels c WHERE c.organization_id = $2', 'member_visibility'],
    ['SELECT s.account_id, u.id, u.name, u.role FROM account_sessions s LEFT JOIN users u ON true', 'auth_session'],
    ['SELECT history_generation FROM organizations WHERE organization_id=$1', 'organization_history'],
    ['WITH mention_page AS MATERIALIZED (\nWITH access AS MATERIALIZED (SELECT (v) AS visible),\npositions AS (SELECT 1 FROM messages m LEFT JOIN topic_read_positions tr ON true),\ncandidates AS (\n    SELECT * FROM positions)', 'topic_page'],
    ['WITH expired AS (SELECT id FROM invites), candidates AS (SELECT id FROM expired) DELETE FROM invites', 'other'],
    ['SELECT EXISTS (SELECT $3 FROM channels WHERE organization_id=$1 AND id=$2 AND kind=$4)', 'dm_check'],
    ['SELECT seq FROM channel_message_sequences WHERE organization_id = $1 AND channel_id = $2', 'watermark_seq'],
    ['SELECT seq, mutation_seq FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2', 'history_page_seq'],
    ['SELECT seq + $3 FROM channel_message_sequences WHERE organization_id=$1 AND channel_id=$2', 'other'],
    ['SELECT pg_advisory_xact_lock_shared($1, $2)', 'channel_advisory_read'],
    ['INSERT INTO messages (id) VALUES ($1)', 'send_insert'],
    ['WITH unread_topics AS MATERIALIZED (SELECT 1) SELECT 1 FOR SHARE', 'row_lock_sql'],
  ];
  assert.deepEqual(cases.map(([query]) => statementGroup(query)), cases.map(([, group]) => group));
});

test('statement summaries discard any SQL text and extra fields', () => {
  const row = { id: '1', group: 'topic_page', calls: 1, execMs: 2 };
  assert.deepEqual(parseStatements(JSON.stringify({ ...row, text: "SELECT 'private Message'", parameters: ['credential'] })),
    [{ queryId: '1', group: 'topic_page', calls: 1, execMs: 2 }]);
  assert.throws(() => parseStatements(JSON.stringify({ ...row, group: 'unknown' })), /Invalid PostgreSQL statement/);
});

test('#769: a DIAGNOSTIC arm with missing evidence skips the remaining arms; formal runs never do', () => {
  assert.equal(remainingArmsSkipped(true, 'Missing DIAGNOSTIC evidence (Topic-list timings (topic_barrier))'), true);
  assert.equal(remainingArmsSkipped(true, undefined), false);
  assert.equal(remainingArmsSkipped(true, ''), false);
  assert.equal(remainingArmsSkipped(false, 'stack launch failed (Error)'), false);
});

test('#758 plan v3.2: a calibrated DIAGNOSTIC send rate is bounded, labelled and passed to k6', () => {
  const recorded = diagnosticSelection({ diagnostic: true, rehearsal: true })!;
  assert.equal(recorded.sendRate, targetSendRate);
  assert.equal(recorded.plan.sendRate, plan(false).sendRate);
  assert.deepEqual(sendRateEnvironment(recorded.plan), []);
  const calibrated = diagnosticSelection({ diagnostic: true, rehearsal: true, 'send-rate': '160' })!;
  assert.equal(calibrated.plan.sendRate, 160);
  assert.equal(calibrated.plan.channelRate, recorded.plan.channelRate);
  assert.deepEqual(calibrated.steps, recorded.steps);
  assert.deepEqual(sendRateEnvironment(calibrated.plan), ['-e', 'MOVE_SEND_RATE=160']);
  assert.match(attributionLabel(calibrated.readLanes, calibrated.plan)!, /^CALIBRATED SEND RATE \(160\/s, target 250\/s\); not the Part D Done-when load$/);
  assert.match(attributionLabel('topics', calibrated.plan)!, /topics only.*CALIBRATED SEND RATE/);
  const minimum = diagnosticSelection({ diagnostic: true, 'send-rate': '50' })!;
  assert.equal(minimum.plan.sendRate, 50);
  assert.deepEqual(sendRateEnvironment(minimum.plan), ['-e', 'MOVE_SEND_RATE=50']);
  const target = diagnosticSelection({ diagnostic: true, 'send-rate': '250' })!;
  assert.equal(target.plan.sendRate, 250);
  assert.deepEqual(sendRateEnvironment(target.plan), []);
  assert.equal(attributionLabel(target.readLanes, target.plan), undefined);
  for (const bad of ['49', '251', '0', '160.5', '1e2', '', 'abc'])
    assert.throws(() => diagnosticSelection({ diagnostic: true, 'send-rate': bad }), /Use --send-rate 50\.\.250/, bad);
  assert.throws(() => diagnosticSelection({ 'send-rate': '160' }), /require --diagnostic/);
  assert.throws(() => diagnosticSelection({ diagnostic: true, smoke: true, 'send-rate': '160' }), /fixed small fixture/);
});
