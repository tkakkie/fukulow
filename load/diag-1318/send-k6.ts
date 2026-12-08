import execution from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import type { Options } from 'k6/options';
import { httpOutcome, publish, uuid } from '../seed.ts';

const input = JSON.parse(open('/inputs/send.json')) as {
  organization: string; channels: string[]; rate: number; seconds: number; walArrivalMs?: number;
};
const bodies = new SharedArray<string>('Phase A W1 bodies', () => JSON.parse(open('/bodies.json')));
const attempts = new Counter('stage_w_attempted'), accepted = new Counter('stage_w_accepted');
const inWindow = new Counter('stage_w_accepted_in_window');
const latency = new Trend('stage_w_ack_ms', true);
const walOutcomes = input.walArrivalMs === undefined ? undefined : {
  http429: new Counter('wal_refused_429'), http500: new Counter('wal_refused_500'), http503: new Counter('wal_refused_503'),
  timeouts: new Counter('wal_client_timeouts'), unexpected: new Counter('wal_unexpected_outcome'),
};

export const options: Options = {
  scenarios: {send: {executor: 'constant-arrival-rate', rate: input.rate, timeUnit: '1s',
    duration: input.walArrivalMs === undefined ? `${input.seconds}s` : `${input.walArrivalMs}ms`,
    preAllocatedVUs: 100, maxVUs: 2000, gracefulStop: '10s'}},
  summaryTrendStats: ['med', 'p(95)', 'p(99)', 'count'],
};

export default function () {
  const i = execution.scenario.iterationInTest;
  const start = execution.scenario.startTime;
  if (i === 0) console.log(`STAGE_W_START ${start}`);
  attempts.add(1);
  const issued = Date.now();
  const response = publish('http://app:8080', input.organization, input.channels[i % input.channels.length], __ENV.STAGE_W_TOKEN, 0,
    {client_message_id: uuid(), body: bodies[i % bodies.length]}, 'stage-w');
  const outcome = httpOutcome(response, 201);
  const ok = outcome === 'accepted';
  const end = Date.now();
  accepted.add(Number(ok));
  inWindow.add(Number(ok && end < start + input.seconds * 1000));
  if (ok) latency.add(end - issued);
  if (!ok && walOutcomes) {
    if (outcome === 'clientTimeouts') walOutcomes.timeouts.add(1);
    else if (response.status === 429) walOutcomes.http429.add(1);
    else if (response.status === 500) walOutcomes.http500.add(1);
    else if (response.status === 503) walOutcomes.http503.add(1);
    else walOutcomes.unexpected.add(1);
  }
}

export function handleSummary(summary: {metrics: Record<string, {values: Record<string, number>}>}) {
  const value = (metric: string, stat = 'count') => summary.metrics[metric]?.values?.[stat];
  if (walOutcomes) return {stdout: 'WAL_CHECK_RESULT ' + JSON.stringify({
    attempted: value('stage_w_attempted') ?? 0, accepted: value('stage_w_accepted') ?? 0,
    acceptedInWindow: value('stage_w_accepted_in_window') ?? 0, iterations: value('iterations') ?? 0,
    dropped: value('dropped_iterations') ?? 0, ackCount: value('stage_w_ack_ms') ?? 0,
    http429: value('wal_refused_429') ?? 0, http500: value('wal_refused_500') ?? 0, http503: value('wal_refused_503') ?? 0,
    timeouts: value('wal_client_timeouts') ?? 0, unexpected: value('wal_unexpected_outcome') ?? 0,
    p50: value('stage_w_ack_ms', 'med') ?? null, p95: value('stage_w_ack_ms', 'p(95)') ?? null,
    p99: value('stage_w_ack_ms', 'p(99)') ?? null,
  }) + '\n'};
  return {stdout: 'STAGE_W_RESULT ' + JSON.stringify({
    attempted: value('stage_w_attempted'), accepted: value('stage_w_accepted'),
    acceptedInWindow: value('stage_w_accepted_in_window'), iterations: value('iterations'),
    dropped: value('dropped_iterations'), ackCount: value('stage_w_ack_ms'),
    p50: value('stage_w_ack_ms', 'med'), p95: value('stage_w_ack_ms', 'p(95)'), p99: value('stage_w_ack_ms', 'p(99)'),
  }) + '\n'};
}
