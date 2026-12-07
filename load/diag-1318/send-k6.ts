import execution from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import type { Options } from 'k6/options';
import { httpOutcome, publish, uuid } from '../seed.ts';

const input = JSON.parse(open('/inputs/send.json')) as {organization: string; channels: string[]; rate: number; seconds: number};
const bodies = new SharedArray<string>('Phase A W1 bodies', () => JSON.parse(open('/inputs/bodies.json')));
const attempts = new Counter('stage_w_attempted'), accepted = new Counter('stage_w_accepted');
const inWindow = new Counter('stage_w_accepted_in_window');
const latency = new Trend('stage_w_ack_ms', true);

export const options: Options = {
  scenarios: {send: {executor: 'constant-arrival-rate', rate: input.rate, timeUnit: '1s', duration: `${input.seconds}s`,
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
  const ok = httpOutcome(response, 201) === 'accepted';
  const end = Date.now();
  accepted.add(Number(ok));
  inWindow.add(Number(ok && end < start + input.seconds * 1000));
  if (ok) latency.add(end - issued);
}

export function handleSummary(summary: {metrics: Record<string, {values: Record<string, number>}>}) {
  const value = (metric: string, stat = 'count') => summary.metrics[metric]?.values?.[stat];
  return {stdout: 'STAGE_W_RESULT ' + JSON.stringify({
    attempted: value('stage_w_attempted'), accepted: value('stage_w_accepted'),
    acceptedInWindow: value('stage_w_accepted_in_window'), iterations: value('iterations'),
    dropped: value('dropped_iterations'), ackCount: value('stage_w_ack_ms'),
    p50: value('stage_w_ack_ms', 'med'), p95: value('stage_w_ack_ms', 'p(95)'), p99: value('stage_w_ack_ms', 'p(99)'),
  }) + '\n'};
}
