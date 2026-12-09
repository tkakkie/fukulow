import assert from 'node:assert/strict';
import test from 'node:test';
import { appEvidence, k6Evidence, parseStatements, requiredReadPhases, steadyChannelListTimings } from './diagnostic-evidence.ts';
import { diagnosticCounters } from './diagnostic-stream.ts';
import { diagnosticRunComplete, reconcileDiagnostic, statementProblems, verifyDiagnosticMoves } from './diagnostic-reconcile.ts';
import { appLogAnchor, retainedAppLog, selectVmClockReading } from './diagnostic.ts';
import { rehearsalPlan, stepId, type Step } from './plan.ts';
import { remainingArmsSkipped, type ReadLanes } from './diagnostic-mode.ts';
import { statusFlags } from './judge.ts';
import { canRerun } from './run.ts';
import { renderDiagnostic } from './report.ts';
import type { DiagnosticSummary } from './diagnostic-integrity.ts';
import { reconcileRequests, type ClientOutcome, type Dispatch, type ServerOutcome } from './diagnostic-requests.ts';
import { committedMoveOperations } from './fixture.ts';
import type { Stack } from '../slice5/stack.ts';

const p = rehearsalPlan();
const step: Step = { part: 'D', arm: 'move', size: 100, round: 1 };
const baseline: Step = { ...step, arm: 'baseline' };
const selection = { readLanes: 'all', readTimingSampleEvery: 8, sendBreakdown: true } as const;
const at = Date.parse('2026-11-25T00:00:01Z');
const iso = (time: number) => new Date(time).toISOString();
const organizations = { partD: 'a', reader: 'b' };
const phase = (lane: string, name: string, fields = {}) => event({ event: 'move_diag_timing', lane,
  phase: name, us: 10, interrupted: false, ...fields });
const event = (fields: object, more = {}) => JSON.stringify({ timestamp: iso(at + 100), fields, ...more });
const route = { send: ['POST', '/api/v1/orgs/{org}/channels/{id}/messages'],
  move: ['POST', '/api/v1/orgs/{org}/channels/{id}/messages/{message_id}/move'],
  topics: ['GET', '/api/v1/orgs/{org}/channels/{id}/topics'],
  reader: ['GET', '/api/v1/orgs/{org}/channels'], channels: ['GET', '/api/v1/orgs/{org}/channels'] } as const;
const complete = (lane: keyof typeof route, status: number, id: string, reason = 'response') =>
  event({ event: 'http_completed' }, { span: {
    method: route[lane][0], route: route[lane][1], status, diagnostic_id: id, diagnostic_reason: reason,
    diagnostic_organization: lane === 'reader' ? organizations.reader : organizations.partD,
  } });
const requestId = (arm: Step, scenario: string, iteration: number) => `${stepId(arm)}-${scenario}-${iteration}`;
const requestTimeoutMs = { send: 10_000, channels: 10_000, topics: 10_000, reader: 10_000, move: 10_000 };
const operationId = (iteration: number) => `00000000-0000-4000-8000-${String(iteration).padStart(12, '0')}`;
const moveDestination = (iteration: number) => operationId(1003 + iteration % 2);

async function fixture(arm = step, send: { attempted: number; rejected503: number; dropped: number; samples: number; early503?: number; clientTimeouts?: number } =
  { attempted: 19, rejected503: 2, dropped: 1, samples: 1 }, readLanes: ReadLanes = 'all', moveTimeouts = 0) {
  // Small arrival rates keep unit fixtures short. D0's production plan still uses the existing rates.
  const plan = { ...p, sendRate: (send.attempted + send.dropped) / p.seconds, channelRate: 1, readerRate: 1 };
  const lane = (attempted: number, rejected503 = 0, droppedIterations = 0) => ({
    attempted, rejected503, droppedIterations, accepted: attempted - rejected503,
    rejected429: 0, otherErrors: 0, clientTimeouts: 0, transportErrors: 0, p95: 1, p99: 1,
  });
  const topicReaders = readLanes === 'all' ? [2, 2, 2, 2] : [];
  const summary: DiagnosticSummary = {
    lanes: { send: lane(send.attempted, send.rejected503, send.dropped), reader: lane(31), channels: lane(20),
      ...(readLanes === 'all' && { topics: lane(8) }),
      ...(arm.arm === 'move' && { move: lane(19, 1, 1) }) },
    started: at, topicReaders, requestTimeoutMs,
    scenarioDrops: { send: send.dropped, ...(arm.arm === 'move' && { move: 1 }), reader: 0, channels: 0,
      ...(readLanes === 'all' && { topic0: 0, topic1: 0, topic2: 0, topic3: 0 }) },
    committedMoves: arm.arm === 'move' ? 18 : undefined, moveVerified: arm.arm === 'move' ? true : undefined,
  };
  const sendLane = summary.lanes.send!;
  sendLane.clientTimeouts = send.clientTimeouts ?? 0;
  sendLane.accepted -= sendLane.clientTimeouts;
  if (summary.lanes.move) {
    summary.lanes.move.clientTimeouts = moveTimeouts;
    summary.lanes.move.accepted -= moveTimeouts;
  }
  const timeoutAt = at + 11_000;
  const points: string[] = [];
  const log: string[] = [];
  const point = (metric: string, value: number, scenario?: string, status?: string, when = at + 100, tags = {}) => {
    points.push(JSON.stringify({ type: 'Point', metric, data: { time: iso(when), value, tags: { scenario, status, ...tags } } }));
  };
  const nextIteration: Record<string, number> = {};
  const attempts = (scenario: string, n: number, code: string, when?: number) => {
    for (let i = 0; i < n; i++) {
      point('iterations', 1, scenario, undefined, when);
      point('iteration_duration', 1, scenario, undefined, when);
      point('http_reqs', 1, scenario, code, when);
      const lane = scenario.startsWith('topic') ? 'topics' : scenario as keyof typeof route;
      if (lane === 'topics') point('move_topic_reads', 1, scenario);
      const iteration = nextIteration[scenario] ?? 0;
      nextIteration[scenario] = iteration + 1;
      const id = requestId(arm, scenario, iteration);
      point('move_request_dispatch', 1, scenario, undefined, undefined, { diagnostic_id: id });
      point('move_request_outcome_ms', 1, scenario, code, when, { diagnostic_id: id, terminal: code === '0' ? 'timeout' : 'response',
        ...(lane === 'move' && { move_operation_id: operationId(iteration), move_accepted: String(code === '200'),
          move_destination_topic_id: moveDestination(iteration) }) });
      if (code !== '0') {
        const reason = code !== '503' ? 'response' : lane === 'send' && i < (send.early503 ?? 0) ? 'limiter_pending_cap' : 'channel_queue_full';
        log.push(complete(lane, Number(code), id, reason));
      }
    }
  };
  for (const [name, row] of Object.entries(summary.lanes)) {
    const label = name as keyof typeof route;
    const code = label === 'send' ? '201' : '200';
    if (label !== 'topics') {
      point('move_scenario_start_ms', at, label, undefined, at);
      attempts(label, row.accepted, code);
      attempts(label, row.rejected503, '503');
      attempts(label, row.clientTimeouts, '0', timeoutAt);
    }
    if (row.droppedIterations) point('dropped_iterations', row.droppedIterations, label);
    for (const counter of diagnosticCounters) {
      for (let i = 0; i < row.attempted; i++)
        point(`move_${counter}`, Number(i < row[counter]), label, undefined, counter === 'clientTimeouts' && i < row[counter] ? timeoutAt : undefined);
    }
    for (let i = 0; i < row.accepted; i++) point('move_success_ms', 1, label);
  }
  for (let i = 0; i < topicReaders.length; i++) {
    point('move_scenario_start_ms', at, `topic${i}`, undefined, at);
    attempts(`topic${i}`, 2, '200');
  }
  point('vus', 3);
  point('vus_max', 10);
  log.push(...Array.from({ length: send.samples }, () => phase('send', 'before_admission')),
    phase('send', 'channel_admission_wait'),
    phase('send', 'admitted_work', { us: 20, request_id: 32, send_children: 1 }),
    phase('send', 'send_topic_record', { request_id: 32 }),
    ...(readLanes === 'all' ? requiredReadPhases.topics.map(name => phase('topics', name)) : []),
    ...requiredReadPhases.channels.map(name => phase('channels', name, { organization: 'a' })),
    phase('channels', 'channel_list_total', { organization: 'b' }),
    ...Array.from({ length: 5 }, () => phase('channels', 'channel_list_total', { organization: 'a' })));
  if (arm.arm === 'move') log.push(phase('move', 'move_access_sql'), phase('move', 'move_chain_lookup'),
    ...Array.from({ length: 18 }, () => phase('move', 'move_apply')));
  if (sendLane.clientTimeouts) log.push(event({ event: 'move_diag_timing', lane: 'send', phase: 'channel_admission_wait',
    us: 12_000_000, interrupted: false, diagnostic_id: requestId(arm, 'send', send.attempted - 1) },
  { timestamp: iso(at + 14_000) }));
  const app = { ...appEvidence(log.join('\n'), organizations), anchorRetained: true, truncationSigns: 0 };
  async function* lines() { yield* points; }
  const groups = ['send_insert', 'channel_advisory_write', 'move_update', 'move_chain_lookup',
    'channel_list_visible', 'channel_list_counts', 'topic_page', 'dm_check', 'channel_advisory_read'];
  const capture = {
    since: iso(at - 500), window: { start: at - 500, end: at + 45_000 },
    clock: { wallMs: 45_500, monotonicMs: 45_500, driftMs: 0,
      start: { hostBeforeMs: at - 520, hostAfterMs: at - 500, vmMs: at - 510, offsetMs: 0, roundTripMs: 20, readingCount: 3 },
      end: { hostBeforeMs: at + 45_000, hostAfterMs: at + 45_020, vmMs: at + 45_010, offsetMs: 0, roundTripMs: 20, readingCount: 3 } },
    app, k6: await k6Evidence(lines()), failures: [] as string[],
    postgres: { statementsAvailable: true, statements: groups.map((group, i) => ({ group, queryId: String(i), calls: 2,
      execMs: 1, estimatedLockMs: 0, estimatedExecExcludingLockMs: 1 })),
    failures: 0, samples: [], skippedTicks: 0, coveredMs: 10_000, steadyCoverageMs: 10_000, waits: [] },
    containers: { samples: [], summary: Object.fromEntries(['app', 'postgres', 'k6'].map(name => [name, {
      samples: 2, missing: 1, peakMemoryBytes: 10, nrThrottledDelta: 0, throttledUsecDelta: 0 }])) },
  };
  return { plan, summary, capture, check: () => reconcileDiagnostic(plan, arm, { ...selection, readLanes }, summary, capture) };
}

test('diagnostic collectors reconcile summary, stream and app through each lane window', async () => {
  const { check } = await fixture();
  assert.deepEqual(check().problems, []);
  assert.equal(check().windows.reader.offered.end - check().windows.send.offered.end, p.drain * 1000);
  assert.equal(check().windows.reader.drained.end - check().windows.reader.offered.end, p.drain * 1000);
});

test('matched send timeout gets its own report state and still fails the original completeness check', async () => {
  const { capture, check } = await fixture(baseline, { attempted: 19, rejected503: 2, dropped: 1, samples: 1, clientTimeouts: 1 });
  const result = check();
  assert.deepEqual(result.sendTimeout, { state: 'client timeout, server work continued', clientTimeouts: 1,
    longWaits: 1, matches: [{ id: requestId(baseline, 'send', 18), timeoutAtMs: at + 11_000, waitStartMs: at + 2_000, waitEndMs: at + 14_000 }], collectorFault: false });
  const mismatch = 'app request outcomes disagree with k6 for Main-timeline sends';
  assert.deepEqual(result.problems, [mismatch]);
  assert.equal(diagnosticRunComplete(true, 1, [result]), false);
  assert.equal(remainingArmsSkipped(true, mismatch), true);
  capture.app.requests.splice(capture.app.requests.findIndex(request => request.lane === 'send' && request.status === 201), 1);
  const withCollectorFault = check();
  assert.equal(withCollectorFault.sendTimeout.matches.length, 1);
  assert.equal(withCollectorFault.sendTimeout.collectorFault, true);
});

test('channels-only sends match k6 timeouts to the same app handler drop', async () => {
  const { capture, summary, check } = await fixture(baseline,
    { attempted: 19, rejected503: 2, dropped: 1, samples: 1, clientTimeouts: 1 }, 'channels');
  const id = requestId(baseline, 'send', 18);
  const app = appEvidence(event({ event: 'move_diag_cancelled', reason: 'handler_dropped' }, {
    timestamp: iso(at + 11_010), span: { method: route.send[0], route: route.send[1], diagnostic_id: id },
  }));
  assert.equal(app.invalidLines, 0);
  const [cancelled] = app.requests;
  capture.app.requests.push(cancelled);
  const result = check();
  assert.deepEqual(result.problems, []);
  assert.equal(diagnosticRunComplete(true, 1, [result]), true);
  assert.equal(result.sendTimeout.state, 'client timeout, server work continued');
  assert.equal(result.requestOutcomes.counts.find(row => row.client === 'timeout')?.server, 'cancelled');
  assert.deepEqual(Object.keys(result.windows), ['send', 'reader', 'channels']);

  const mismatch = 'app request outcomes disagree with k6 for Main-timeline sends';
  summary.lanes.send!.clientTimeouts = 0;
  assert.ok(check().problems.includes(mismatch));
  summary.lanes.send!.clientTimeouts = 1;
  capture.app.requests.push(cancelled);
  assert.ok(check().problems.includes(mismatch));
  capture.app.requests.pop();
  capture.app.requests[capture.app.requests.length - 1] = { ...cancelled, id: requestId(baseline, 'send', 999) };
  assert.ok(check().problems.includes(mismatch));
  capture.app.requests[capture.app.requests.length - 1] = { ...cancelled, status: 201, reason: 'response' };
  assert.ok(check().problems.includes(mismatch));

  // Offset 0 + round trip 20 / 2 + 1 ms gives 11 ms of measured clock uncertainty.
  const client = capture.k6.requestOutcomes.find(row => row.id === id)!;
  const dispatch = capture.k6.requestDispatches.find(row => row.id === id)!;
  const deadline = dispatch.at + requestTimeoutMs.send;
  for (const [dropAt, matched] of [
    [deadline - 12, false], [deadline - 11, true], [deadline - 10, true],
    [client.at + 10, true], [client.at + 11, true], [client.at + 12, false],
  ] as const) {
    capture.app.requests[capture.app.requests.length - 1] = { ...cancelled, at: dropAt };
    assert.deepEqual(check().problems, matched ? [] : [mismatch], `drop at ${dropAt - deadline} ms from deadline`);
  }
  // A drop logged before the dispatch cannot explain the timeout.
  capture.app.requests[capture.app.requests.length - 1] = { ...cancelled, at: client.at };
  dispatch.at = client.at + 1;
  assert.ok(check().problems.includes(mismatch));
});

test('an equal-status 503 on the wrong lane is a mismatch', async () => {
  const { capture, check } = await fixture();
  capture.app.requests.find(request => request.lane === 'move' && request.status === 503)!.lane = 'send';
  assert.match(check().problems.join(), /app request outcomes disagree with k6 for Move/);
  assert.equal(check().requestOutcomes.exceptions.at(0)?.classification, 'mismatched status');
});

test('send sample coverage rejects short traces despite many queue-full 503s', async () => {
  const send = { attempted: 320, rejected503: 20, dropped: 0, samples: 1 };
  const { check } = await fixture(step, send);
  assert.deepEqual(check().problems, ['incomplete or excess before_admission sample coverage']);
  const complete = await fixture(step, { ...send, samples: 10 });
  assert.deepEqual(complete.check().problems, []);
});

test('send sample coverage allows 503s that can stop the send before admission', async () => {
  const { check } = await fixture(step, { attempted: 320, rejected503: 20, dropped: 0, samples: 1, early503: 9 });
  assert.deepEqual(check().problems, []);
});

test('collector reconciliation rejects out-of-window points and incomplete app completion traces', async () => {
  const { capture, check } = await fixture();
  capture.k6.stream.series.move.iteration_duration.count--;
  capture.k6.stream.series.send.dropped_iterations.last = at + (p.seconds + 1) * 1000;
  capture.app.requests.find(request => request.status === 503)!.at = at + 45_000;
  capture.app.requests.splice(capture.app.requests.findIndex(request => request.lane === 'reader'), 1);
  assert.match(check().problems.join(), /dropped_iterations outside its window/);
  assert.match(check().problems.join(), /move: HTTP requests, completed iterations, durations or Topic reads disagree/);
  assert.match(check().problems.join(), /app request outcomes outside the lane window/);
  assert.match(check().problems.join(), /app request outcomes disagree with k6 for Second-Organization Channel list/);
});

test('Topic list aggregate points must stay inside the outer arm window', async () => {
  const { capture, check } = await fixture();
  const points = capture.k6.stream.series.topics.move_attempted;
  capture.window.end = at + 100;
  points.last = capture.window.end + 101;
  assert.deepEqual(check().problems, ['Topic list: move_attempted outside its window']);
});

test('collector reconciliation rejects invalid k6 stream points', async () => {
  const { capture, check } = await fixture();
  capture.k6.stream.invalidPoints = 1;
  assert.deepEqual(check().problems, ['invalid k6 stream points']);
});

test('collector reconciliation rejects unexpected k6 scenarios', async () => {
  const { capture, check } = await fixture(baseline);
  capture.k6.stream.series.move = capture.k6.stream.series.send;
  assert.deepEqual(check().problems, ['unexpected or unbounded k6 scenarios (move)']);
});

test('collector reconciliation detects a mismatched trend and loss of sampled read phases despite complete HTTP logs', async () => {
  const { capture, summary, check } = await fixture();
  summary.lanes.send!.p99 = 3;
  capture.app.byLane.channels.phasesUs.channel_list_total.count = 2;
  assert.match(check().problems.join(), /summary and stream latency percentiles disagree/);
  assert.match(check().problems.join(), /channel_list_total sample coverage/);
});

test('collector reconciliation matches the retained D0 p99 values on ARM64', async () => {
  const { capture, summary, check } = await fixture(baseline);
  const retained = [
    { lane: 'reader', count: 63, neighbors: [14.969133, 21.827949], summary: 17.575483079999994, stream: 17.57548308000002 },
    { lane: 'topics', count: 6338, neighbors: [52.763218, 53.150976], summary: 53.007505539999975, stream: 53.00750554000005 },
  ] as const;
  async function* lines() {
    for (const { lane, count, neighbors } of retained) {
      const lower = Math.floor(0.99 * (count - 1));
      // Synthetic neighbors reproduce the retained result for each rounding path.
      for (let i = 0; i < count; i++) {
        const value = i < lower ? 1 : i === lower ? neighbors[0] : neighbors[1];
        yield JSON.stringify({ type: 'Point', metric: 'move_success_ms', data: { time: iso(at), value, tags: { scenario: lane } } });
      }
    }
  }
  const arm64 = (await k6Evidence(lines(), true)).stream.latencies;
  const amd64 = (await k6Evidence(lines(), false)).stream.latencies;
  for (const { lane, summary: p99, stream } of retained) {
    assert.equal(amd64[lane].p99, stream);
    assert.equal(arm64[lane].p99, p99);
    summary.lanes[lane]!.p99 = p99;
    capture.k6.stream.latencies[lane] = arm64[lane];
  }
  assert.deepEqual(check().problems, []);
  summary.lanes.reader!.p99 = retained[0].summary + 0.000001;
  assert.deepEqual(check().problems, ['summary and stream latency percentiles disagree']);
});

test('required SQL groups need positive-call rows, and an empty result disables statement attribution', async () => {
  assert.deepEqual(statementProblems(['topic_page'], parseStatements('')), ['topic_page']);
  assert.deepEqual(statementProblems(['topic_page'], parseStatements('{"id":"1","group":"topic_page","calls":0,"execMs":0}')), ['topic_page']);
  const { capture, check } = await fixture();
  capture.postgres.statements = [];
  capture.postgres.statementsAvailable = false;
  const rows = check().checks;
  assert.match(rows.find(row => row.metric === 'PostgreSQL statements')?.reasons.join() ?? '', /empty or missing statement result.*topic_page/);
  assert.equal(rows.find(row => row.metric.startsWith('PostgreSQL waits'))?.status, 'NOT EVALUATED');
});

test('PostgreSQL wait attribution requires steady-window coverage', async () => {
  const { capture, check } = await fixture();
  capture.postgres.steadyCoverageMs--;
  assert.deepEqual(check().problems, ['PostgreSQL wait sample coverage']);
});

test('k6 VU attribution requires a paired active and allocated gauge', async () => {
  const { capture, check } = await fixture();
  const point = capture.k6.vus[0];
  capture.k6.vus = [{ at: point.at, active: point.active }, { at: point.at + 1, allocated: point.allocated }];
  assert.deepEqual(check().problems, ['missing paired k6 VU gauges']);
});

test('container CPU and memory require two samples outside smoke and one in smoke', async () => {
  const { plan, summary, capture, check } = await fixture();
  const smoke = () => reconcileDiagnostic({ ...plan, smoke: true }, step, selection, summary, capture);
  const sample = capture.containers.summary.app;
  sample.samples = 1;
  assert.deepEqual(check().problems, ['insufficient app cgroup samples (1 of 2 required)']);
  assert.deepEqual(smoke().problems, []);
  sample.samples = 0;
  assert.deepEqual(check().problems, ['insufficient app cgroup samples (0 of 2 required)']);
  assert.deepEqual(smoke().problems, ['insufficient app cgroup samples (0 of 1 required)']);
});

test('missing Docker anchors, malformed log output, collector errors and clock drift stay reportable', async () => {
  const line = `${iso(at - 1)} last log`;
  const anchor = appLogAnchor('', line + '\n');
  const window = { start: at, end: at + 1000 };
  assert.equal(retainedAppLog(line, anchor, window, organizations).anchorRetained, true);
  const damaged = retainedAppLog('Error grabbing logs: truncated', anchor, window, organizations);
  assert.deepEqual([damaged.anchorRetained, damaged.truncationSigns], [false, 1]);
  assert.equal(retainedAppLog(line + '\n' + complete('send', 201, requestId(step, 'send', 0)), anchor, window, organizations).truncationSigns, 1);
  const { capture, check } = await fixture();
  capture.app = damaged;
  capture.failures.push('k6 stream: output buffer limit');
  capture.postgres.failures = 1;
  capture.clock.driftMs = 300;
  const result = check();
  assert.match(result.problems.join(), /possible rotation/);
  assert.match(result.problems.join(), /truncated, malformed or unreadable/);
  assert.match(result.problems.join(), /PostgreSQL activity collector failure/);
  assert.match(result.problems.join(), /k6 stream: output buffer limit/);
  assert.match(result.problems.join(), /wall-clock vs monotonic elapsed drift/);
});

test('Docker VM clock selection uses the shortest round trip and its host midpoint', () => {
  const best = { hostBeforeMs: 1300, hostAfterMs: 1341, vmMs: 1325 };
  assert.deepEqual(selectVmClockReading([
    { hostBeforeMs: 1000, hostAfterMs: 1270, vmMs: 1135 },
    best,
    { hostBeforeMs: 1400, hostAfterMs: 1450, vmMs: 1425 },
  ]), { ...best, offsetMs: 4.5, roundTripMs: 41, readingCount: 3 });
  assert.equal(selectVmClockReading([]), null);
});

test('diagnostic accepts Docker VM clock readings within the round-trip and offset allowances', async () => {
  const { capture, check } = await fixture();
  capture.clock.end = { ...capture.clock.end, hostAfterMs: at + 45_200, vmMs: at + 45_200, offsetMs: 100, roundTripMs: 200 };
  const result = check();
  assert.deepEqual(result.problems, []);
  assert.equal(result.checks.find(row => row.metric === 'Collector integrity')?.status, 'EVALUATED');
});

test('diagnostic reports a too-slow Docker VM clock reading at either arm boundary', async () => {
  for (const boundary of ['start', 'end'] as const) {
    const { capture, check } = await fixture();
    const reading = capture.clock[boundary];
    reading.hostAfterMs = reading.hostBeforeMs + 201;
    reading.vmMs = reading.hostBeforeMs + 250;
    reading.roundTripMs = 201;
    reading.offsetMs = 149.5;
    const result = check();
    assert.deepEqual(result.problems, [`host vs Docker VM clock reading too slow at arm ${boundary} (round trip 201 ms)`]);
    assert.equal(result.checks.find(row => row.metric === 'Collector integrity')?.status, 'NOT EVALUATED');
  }
});

test('diagnostic rejects a 2 s Docker VM clock offset at either arm boundary', async () => {
  for (const [boundary, offsetMs] of [['start', 2000], ['end', -2000]] as const) {
    const { capture, check } = await fixture();
    capture.clock[boundary].vmMs += offsetMs;
    capture.clock[boundary].offsetMs = offsetMs;
    const result = check();
    assert.deepEqual(result.problems, [`host vs Docker VM clock offset at arm ${boundary} exceeds 100 ms`]);
    assert.equal(result.checks.find(row => row.metric === 'Collector integrity')?.status, 'NOT EVALUATED');
  }
});

test('diagnostic report labels main-timeline sends and excludes Topic sends and topics_last_seq maintenance', async () => {
  const { check } = await fixture();
  const { checks, clock, sendTimeout, utilisation, requestOutcomes } = check();
  assert.deepEqual(checks.find(row => row.metric.includes('send_topic_record')), {
    metric: 'Main-timeline sends send_topic_record no-op hook on the main timeline', status: 'EVALUATED', reasons: [],
  });
  const window = { start: at, end: at + 60_000 };
  const app = appEvidence([
    phase('channels', 'channel_list_auth_hold', { organization: organizations.partD }),
    phase('channels', 'channel_list_data_hold', { organization: organizations.reader, us: 200 }),
    phase('channels', 'channel_counts_sql', { organization: organizations.reader, us: 500 }),
    event({ event: 'move_diag_timing', lane: 'channels', organization: organizations.reader,
      phase: 'channel_counts_sql', us: 10, interrupted: false }, { timestamp: iso(window.end + 100) }),
  ].join('\n'), organizations, { start: at, end: window.end + 11_000 });
  const markdown = renderDiagnostic([{ step, checks, clock, server: app.byLane, diagnostics: { sendTimeout, utilisation, requestOutcomes,
    committedMessages: { at, count: 0 },
    steadyCpu: { window, app: null, postgres: null },
    steadyChannelList: steadyChannelListTimings(window, app.timing),
    postgres: { tableSnapshots: 2, logAutovacuumMinDurationMs: 0, activitySamples: 5, sampleSeconds: 5,
      countsIntervals: 4, log: { file: 'diag-postgres.log', vacuumEvents: 2 }, failures: ['pg_stat_activity / pg_stat_statements'] },
    host: { records: 2, thermalSamples: 6, sampleSeconds: 5 },
  } }], [], true, 'all');
  for (const boundary of ['start', 'end'])
    assert.ok(markdown.includes(`Docker VM minus host clock offset at arm ${boundary} was 0.0 ms (round trip 20 ms).`));
  assert.match(markdown, /Main-timeline sends send_topic_record no-op hook on the main timeline/);
  assert.match(markdown, /NOT EVALUATED\*\* — send into a Topic/);
  assert.match(markdown, /NOT EVALUATED\*\* — send-time topics_last_seq update/);
  assert.match(markdown, /Topic record operation is a no-op/);
  assert.match(markdown, /\*\*Report only\*\*/);
  assert.match(markdown, /Channel list \(full arm window, including drain\) · Auth checkout mean 0\.010 ms \(n=1\)/);
  assert.match(markdown, /Channel list \(steady interval used for CPU and request rates\) · Auth checkout mean 0\.010 ms \(n=1\)/);
  assert.match(markdown, /Second-Organization Channel list \(full arm window, including drain\).*Sampled count SQL mean 255\.0 µs, p50\/p95 10\.0\/500\.0 µs \(n=2\)/);
  assert.match(markdown, /Second-Organization Channel list \(steady interval used for CPU and request rates\).*data checkout mean 0\.200 ms \(n=1\).*Sampled count SQL mean 500\.0 µs, p50\/p95 500\.0\/500\.0 µs \(n=1\)/);
  assert.match(markdown, /Committed Messages in the hot Channel observed after the arm · 0/);
  assert.match(markdown, /Per-Channel utilisation .*with admitted_work p50 20 µs and one permit/);
  assert.match(markdown, /2\/2 table snapshots.*5 all-backend activity samples, 4 usable Channel-list counts statement intervals/);
  assert.match(markdown, /\[diag-postgres\.log\]\(diag-postgres\.log\) with 2 autovacuum or autoanalyze events/);
  assert.match(markdown, /Missing PostgreSQL readings · pg_stat_activity \/ pg_stat_statements/);
  assert.match(markdown, /Ubuntu host · 2\/2 host records and 6 thermal samples/);
});

test('diagnostic report claims the Topic-list change only when Topic reads run', () => {
  for (const readLanes of ['all', 'topics'] as const)
    assert.match(renderDiagnostic([], [], false, readLanes), /and the Topic-list change/);
  assert.doesNotMatch(renderDiagnostic([], [], false, 'channels'), /and the Topic-list change/);
});

test('diagnostic report shows the calibrated send rate before any arm capture', () => {
  const attribution = 'CALIBRATED SEND RATE (160/s, target 250/s); not the Part D Done-when load';
  const defaultReport = renderDiagnostic([], [], false, 'all', undefined);
  assert.doesNotMatch(defaultReport, /CALIBRATED SEND RATE|Part D Done-when load/);
  const calibratedReport = renderDiagnostic([], [], false, 'all', attribution);
  assert.equal(calibratedReport, defaultReport.replace('# Part D diagnostic\n\n', `# Part D diagnostic\n\n**${attribution}**\n\n`));
});

test('a failed baseline stops before Move and an incomplete diagnostic arm cannot produce success or retry', async () => {
  const head = await fixture(baseline);
  const tail = await fixture(step);
  assert.equal(diagnosticRunComplete(true, 2, [head.check(), tail.check()]), true);
  head.summary.topicReaders!.pop();
  const arm = head.check();
  const problem = arm.problems.join(', ');
  assert.equal(remainingArmsSkipped(true, problem), true);
  assert.equal(canRerun({ problem }, false, false, false, true), false);
  const complete = diagnosticRunComplete(true, 2, [arm]);
  assert.equal(complete, false);
  assert.equal(diagnosticRunComplete(true, 2, [arm, tail.check()]), false);
  tail.summary.committedMoves = 0;
  assert.equal(diagnosticRunComplete(true, 2, [{ checks: [{ metric: 'test', status: 'EVALUATED', reasons: [] }] }, tail.check()]), false);
  assert.deepEqual(statusFlags({ passed: complete, finished: true, cleanupIssues: 0, stoppedEarly: true, armProblem: true,
    diagnostic: true, diagnosticIncomplete: !complete }), { failed: true, invalidEvidence: true });
});

// The former join compared HTTP status histograms within a lane's window.
function aggregateStatusesAgree(clients: { status: number }[], servers: { status: number }[]) {
  const statuses = (rows: { status: number }[]) => rows.map(row => row.status).sort((a, b) => a - b).join(',');
  return statuses(clients) === statuses(servers);
}

test('exact matches are counted by lane and status, and equal totals cannot substitute a different ID', async () => {
  const { capture, check } = await fixture();
  assert.equal(check().requestOutcomes.exceptions.length, 0);
  assert.equal(check().requestOutcomes.counts.find(row => row.lane === 'send' && row.server === '503')?.count, 2);

  const client = capture.k6.requestOutcomes.find(row => row.scenario === 'send' && row.status === 503)!;
  const unrelated = requestId(step, 'send', 999);
  capture.app.requests.find(row => row.id === client.id)!.id = unrelated;
  assert.equal(aggregateStatusesAgree(capture.k6.requestOutcomes, capture.app.requests), true);
  assert.deepEqual(check().requestOutcomes.exceptions.map(row => [row.id, row.classification]), [
    [client.id, 'client-only'], [unrelated, 'server-only'],
  ]);
  assert.equal(diagnosticRunComplete(true, 1, [check()]), false);
});

test('duplicate server IDs are rejected even when the status totals agree', async () => {
  const { capture, check } = await fixture();
  const [first, second] = capture.app.requests.filter(row => row.lane === 'send' && row.status === 503);
  const missingId = second.id;
  second.id = first.id;
  assert.equal(aggregateStatusesAgree(capture.k6.requestOutcomes, capture.app.requests), true);
  assert.deepEqual(check().requestOutcomes.exceptions.map(row => [row.id, row.classification]), [
    [first.id, 'duplicate ID'], [missingId, 'client-only'],
  ]);
  assert.equal(diagnosticRunComplete(true, 1, [check()]), false);
});

test('exchanged HTTP statuses are mismatches even when the status totals agree', async () => {
  const { capture, check } = await fixture();
  const sent = capture.app.requests.find(row => row.lane === 'send' && row.status === 201)!;
  const rejected = capture.app.requests.find(row => row.lane === 'send' && row.status === 503)!;
  [sent.id, rejected.id] = [rejected.id, sent.id];
  assert.equal(aggregateStatusesAgree(capture.k6.requestOutcomes, capture.app.requests), true);
  assert.deepEqual(check().requestOutcomes.exceptions.map(row => row.classification), ['mismatched status', 'mismatched status']);
  assert.equal(diagnosticRunComplete(true, 1, [check()]), false);
});

test('warm-a shape identifies five early app 503s that k6 observed as timeouts', async () => {
  const { capture, check } = await fixture(baseline,
    { attempted: 1600, rejected503: 338, dropped: 0, samples: 50, clientTimeouts: 964 });
  const timeouts = capture.k6.requestOutcomes.filter(row => row.scenario === 'send' && row.terminal === 'timeout');
  const ids = timeouts.slice(0, 5).map(row => row.id);
  capture.app.requests.push(...ids.map(id => ({ id, lane: 'send' as const, at: at + 10_088, status: 503, reason: 'channel_queue_full' })));
  const client503 = capture.k6.requestOutcomes.filter(row => row.scenario === 'send' && row.status === 503).length;
  const server503 = capture.app.requests.filter(row => row.lane === 'send' && row.status === 503).length;
  assert.deepEqual([server503, client503, timeouts.length], [343, 338, 964]);

  const { checks, sendTimeout, utilisation, requestOutcomes } = check();
  assert.deepEqual(requestOutcomes.exceptions.filter(row => row.classification === 'server-only').map(row => row.id), ids);
  assert.equal(requestOutcomes.exceptions.filter(row => row.classification === 'client-only').length, 959);
  const markdown = renderDiagnostic([{ step: baseline, checks, diagnostics: { sendTimeout, utilisation, requestOutcomes } }], [], false, 'all');
  assert.ok(markdown.includes(`| Main-timeline sends | server-only | timeout | 503 | channel_queue_full | 5 | ${ids.join(', ')} |`));
  assert.equal(diagnosticRunComplete(true, 1, [check()]), false);

  // Pairing those same five responses with unseen client IDs preserves the old aggregate gap.
  for (const [i, request] of capture.app.requests.slice(-5).entries()) request.id = requestId(baseline, 'send', 2000 + i);
  assert.equal(capture.app.requests.filter(row => row.lane === 'send' && row.status === 503).length - client503, 5);
  assert.equal(check().requestOutcomes.exceptions.filter(row => row.classification === 'server-only' && row.client !== undefined).length, 0);
});

test('read failures require a known admission 503 or a paired timeout for the same request ID', async () => {
  for (const [status, reason] of [
    [503, 'channel_queue_full'], [503, 'channel_list_organization_queue'], [500, 'response'], [0, 'handler_dropped'], [0, 'unclassified'],
  ] as const) {
    const { capture, summary, check } = await fixture();
    const client = capture.k6.requestOutcomes.find(row => row.scenario === 'channels')!;
    const server = capture.app.requests.find(row => row.id === client.id)!;
    client.status = status;
    client.terminal = status === 0 ? 'timeout' : 'response';
    server.status = reason === 'unclassified' ? 503 : status;
    server.reason = reason;
    const outcome = status === 503 ? 'rejected503' : status === 500 ? 'otherErrors' : 'clientTimeouts';
    const row = summary.lanes.channels!;
    row.accepted--;
    row[outcome]++;
    const series = capture.k6.stream.series.channels;
    series.move_accepted.sum--;
    series.move_success_ms.count--;
    series[`move_${outcome}`].sum++;
    series.http_200.sum--;
    series[`http_${status}`] = { ...series.http_200, count: 1, sum: 1 };
    if (status === 503 || status === 0) {
      if (status === 0) {
        const dispatch = capture.k6.requestDispatches.find(row => row.id === client.id)!;
        client.at = server.at = dispatch.at + requestTimeoutMs.channels;
        if (server.status === 503) {
          const threshold = server.at - 11;
          server.at = threshold - 1;
          assert.ok(check().problems.includes('channels: unexplained read failures'));
          server.at = threshold;
          const result = check().requestOutcomes;
          assert.equal(result.explainedTimeoutsByLane.channels, 1);
          assert.equal(result.explained503ByLane.channels, undefined);
        }
        const disagree = 'app request outcomes disagree with k6 for Channel list';
        client.terminal = 'cancelled';
        assert.ok(check().problems.includes(disagree));
        client.terminal = 'timeout';
        row.clientTimeouts--;
        assert.ok(check().problems.includes(disagree));
        row.clientTimeouts++;
      }
      assert.deepEqual(check().problems, []);
      server.id = requestId(step, 'channels', 999);
      if (status === 503) assert.equal(aggregateStatusesAgree(capture.k6.requestOutcomes, capture.app.requests), true);
    }
    assert.ok(check().problems.includes('channels: unexplained read failures'));
    assert.equal(diagnosticRunComplete(true, 1, [check()]), false);
  }
});

test('timeouts pair with handler drops in the recorded #1321 §7 shape', () => {
  // Verbatim records from the §7 run (b) baseline arm; its clock readings were offset 37 ms, round trip 82 ms.
  const dispatches: Dispatch[] = [
    { id: 'D-100-r1-baseline-send-14', scenario: 'send', at: 1796415231754.669 },
    { id: 'D-100-r1-baseline-topic0-4', scenario: 'topic0', at: 1796415240749.8796 },
  ];
  const clients: ClientOutcome[] = [
    { id: 'D-100-r1-baseline-send-14', scenario: 'send', at: 1796415241755.1606, status: 0, terminal: 'timeout', durationMs: 10000.02774 },
    { id: 'D-100-r1-baseline-topic0-4', scenario: 'topic0', at: 1796415250750.4736, status: 0, terminal: 'timeout', durationMs: 10000.447698 },
  ];
  const servers: ServerOutcome[] = [
    { id: 'D-100-r1-baseline-send-14', lane: 'send', at: 1796415241755.186, status: 0, reason: 'handler_dropped' },
    { id: 'D-100-r1-baseline-topic0-4', lane: 'topics', at: 1796415250750.484, status: 0, reason: 'handler_dropped' },
  ];
  const tolerance = 37 + 82 / 2 + 1;
  const paired = reconcileRequests(dispatches, clients, servers, tolerance, requestTimeoutMs);
  assert.deepEqual(paired.exceptions, []);
  assert.deepEqual(paired.explainedTimeoutsByLane, { send: 1, topics: 1 });
  // The widest observed gap in run (b) was -28 ms; a drop outside the tolerance stays unexplained.
  const late = servers.map(server => ({ ...server, at: server.at + tolerance + 1 }));
  assert.deepEqual(reconcileRequests(dispatches, clients, late, tolerance, requestTimeoutMs).exceptions.map(row => row.classification),
    ['server-only', 'server-only']);
  const move = reconcileRequests([{ ...dispatches[0], id: 'D-100-r1-move-move-1', scenario: 'move' }],
    [{ ...clients[0], id: 'D-100-r1-move-move-1', scenario: 'move' }],
    [{ ...servers[0], id: 'D-100-r1-move-move-1', lane: 'move' }], tolerance, requestTimeoutMs);
  assert.deepEqual(move.exceptions, []);
  assert.deepEqual(move.explainedTimeoutsByLane, { move: 1 });
});

test('each lane uses its configured timeout and counts a boundary 503 as a timeout', () => {
  const id = requestId(baseline, 'topic0', 1);
  const dispatch = { id, scenario: 'topic0', at } as const;
  const client = { ...dispatch, at: at + 16_200, status: 0, terminal: 'timeout', durationMs: 16_000 } as const;
  const configured = { ...requestTimeoutMs, topics: 16_000 };
  const tolerance = 40;
  const lower = at + configured.topics - tolerance;
  for (const [status, reason] of [[0, 'handler_dropped'], [503, 'channel_queue_full'], [503, 'shutdown']] as const) {
    for (const delta of [-1, 0, 1, 300]) {
      const server = { id, lane: 'topics', at: lower + delta, status, reason } as const;
      const result = reconcileRequests([dispatch], [client], [server], tolerance, configured);
      const paired = delta >= 0 && (status === 503 || server.at <= client.at + tolerance);
      assert.deepEqual(result.exceptions.map(row => row.classification), paired ? [] : ['server-only'], `${reason} ${delta}`);
      assert.deepEqual(result.explainedTimeoutsByLane, paired ? { topics: 1 } : {});
      assert.deepEqual(result.explained503ByLane, {});
    }
  }
});

test('PostgreSQL verifies each accepted Move and counts only paired timeouts that committed', async t => {
  const { capture, summary, check } = await fixture(step, undefined, 'all', 2);
  for (const client of capture.k6.requestOutcomes.filter(row => row.scenario === 'move' && row.terminal === 'timeout')) {
    capture.app.requests.push({ id: client.id, lane: 'move', at: at + 10_090, status: 0, reason: 'handler_dropped' });
  }
  const accepted = Array.from({ length: 16 }, (_, i) => operationId(i));
  const rejected = operationId(16), timedOut = operationId(17), unknown = operationId(999);
  const data = { organization: operationId(1000),
    chain: { channel: operationId(1001), root: operationId(1002) } } as Parameters<typeof committedMoveOperations>[1];
  const row = (id: string, channel = data.chain.channel, message = data.chain.root,
    destination = moveDestination(Number(id.slice(-12)))) => [id, channel, message, destination].join('|');
  const validRows = [...accepted, timedOut].map(id => row(id));
  let committed = validRows;
  const sql = (query: string) => {
    assert.match(query, /SELECT operation_id, channel_id, message_id, destination_topic_id\s+FROM channel_log WHERE organization_id = '00000000-0000-4000-8000-000000001000'/);
    assert.match(query, /kind = 'move' AND \(channel_id <> '00000000-0000-4000-8000-000000001001' OR event_seq > 42\)/);
    return committed.join('\n');
  };
  const verify = () => verifyDiagnosticMoves(committedMoveOperations({ sql } as Stack, data, 42), data.chain, summary, capture);

  assert.deepEqual(verify(), { committedMoves: 17, committedTimedOutMoves: 1, moveVerified: true });
  Object.assign(summary, verify());
  assert.deepEqual(check().problems, []);
  assert.equal(summary.lanes.move!.accepted, 16);
  assert.equal(summary.lanes.move!.clientTimeouts, 2);

  for (const rows of [
    [...accepted, unknown], [...accepted, rejected], [...accepted.slice(1), unknown, timedOut], [...accepted, timedOut, timedOut],
  ]) {
    committed = rows.map(id => row(id));
    assert.equal(verify().moveVerified, false);
  }

  for (const [label, misplaced] of [
    ['wrong Channel', row(accepted[0], operationId(1005))],
    ['wrong Message', row(accepted[0], undefined, operationId(1006))],
    ['wrong destination Topic', row(accepted[0], undefined, undefined, moveDestination(1))],
  ]) {
    await t.test(`PostgreSQL rejects a Move with the ${label}`, () => {
      committed = [misplaced, ...validRows.slice(1)];
      assert.equal(verify().moveVerified, false);
    });
  }
  committed = [...validRows.slice(0, -1), row(timedOut, undefined, undefined, moveDestination(0))];
  assert.equal(verify().moveVerified, false);

  committed = validRows;
  const drop = capture.app.requests.find(row => row.id === requestId(step, 'move', 17))!;
  drop.at = at + 10_088;
  assert.deepEqual(verify(), { committedMoves: 17, committedTimedOutMoves: 0, moveVerified: false });
  assert.ok(check().problems.includes('app request outcomes disagree with k6 for Move'));
  committed = accepted.map(id => row(id));
  assert.deepEqual(verify(), { committedMoves: 16, committedTimedOutMoves: 0, moveVerified: true });
});

test('a positive HTTP status with a non-response terminal is a mismatch', async () => {
  const { capture, check } = await fixture();
  const client = capture.k6.requestOutcomes.find(row => row.scenario === 'send' && row.status === 503)!;
  const server = capture.app.requests.find(row => row.id === client.id)!;
  for (const terminal of ['timeout', 'cancelled', 'transport_error'] as const) {
    client.terminal = terminal;
    const { requestOutcomes } = check();
    assert.deepEqual(requestOutcomes.exceptions.map(row => [row.id, row.classification]), [[client.id, 'mismatched status']]);
    assert.equal(requestOutcomes.explained503ByLane.send, 1);
  }

  client.terminal = 'cancelled';
  server.status = 0;
  server.reason = 'handler_dropped';
  assert.equal(check().requestOutcomes.exceptions.find(row => row.id === client.id)?.classification, 'mismatched status');
});

test('a dispatch with no client terminal event retains the observed server cancellation', async () => {
  const { capture, check } = await fixture();
  const i = capture.k6.requestOutcomes.findIndex(row => row.scenario === 'send');
  const [client] = capture.k6.requestOutcomes.splice(i, 1);
  const server = capture.app.requests.find(row => row.id === client.id)!;
  server.status = 0;
  server.reason = 'handler_dropped';
  server.at = capture.k6.requestDispatches.find(row => row.id === client.id)!.at + requestTimeoutMs.send;
  const { requestOutcomes } = check();
  assert.deepEqual(requestOutcomes.exceptions.map(row => [row.id, row.classification, row.server?.reason]),
    [[client.id, 'server-only', 'handler_dropped']]);
  assert.equal(requestOutcomes.counts.find(row => row.classification === 'server-only')?.client, 'no terminal outcome');
  assert.deepEqual(requestOutcomes.explainedTimeoutsByLane, {});
});
