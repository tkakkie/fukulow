import execution from 'k6/execution';
import { SharedArray } from 'k6/data';
import { Counter, Trend } from 'k6/metrics';
import type { Options } from 'k6/options';
import { httpOutcome, publish, uuid } from '../seed.ts';
import { walSendOutcome, walTransportCodes } from './wal-send-outcome.ts';

const input = JSON.parse(open('/inputs/send.json')) as {
  organization: string; channels: string[]; rate: number; seconds: number; walArrivalMs?: number; residual?: boolean;
};
const bodies = new SharedArray<string>('Phase A W1 bodies', () => JSON.parse(open('/bodies.json')));
const attempts = new Counter('stage_w_attempted'), accepted = new Counter('stage_w_accepted');
const inWindow = new Counter('stage_w_accepted_in_window');
const latency = new Trend('stage_w_ack_ms', true);
const walOutcomes = input.walArrivalMs === undefined ? undefined : {
  refusals: {429: new Counter('wal_refused_429'), 500: new Counter('wal_refused_500'), 503: new Counter('wal_refused_503')},
  transport: new Map(walTransportCodes.map(code => [code, new Counter(`wal_transport_${code}`)])),
  unexpected: new Counter('wal_unexpected_outcome'),
  loggedUnexpected: false,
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
  const end = input.residual ? Date.now() : undefined;
  const outcome = walOutcomes ? walSendOutcome(response) : httpOutcome(response, 201);
  const ok = outcome === 'accepted';
  const finished = end ?? Date.now();
  if (input.residual) {
    console.log('RESIDUAL_SEND ' + JSON.stringify([i, issued, finished, response?.status ?? 0, response?.error_code ?? 0]));
  }
  accepted.add(Number(ok));
  inWindow.add(Number(ok && finished < start + input.seconds * 1000));
  if (ok) latency.add(finished - issued);
  if (!ok && walOutcomes) {
    if (outcome === 429 || outcome === 500 || outcome === 503) walOutcomes.refusals[outcome].add(1);
    else if (typeof outcome === 'number') walOutcomes.transport.get(outcome)!.add(1);
    else {
      walOutcomes.unexpected.add(1);
      if (!walOutcomes.loggedUnexpected) {
        walOutcomes.loggedUnexpected = true;
        const error = JSON.stringify(String(response?.error ?? '').slice(0, 200));
        console.log(`WAL_UNEXPECTED_OUTCOME status=${response?.status} error_code=${response?.error_code} error=${error}`);
      }
    }
  }
}

export function handleSummary(summary: {metrics: Record<string, {values: Record<string, number>}>}) {
  const value = (metric: string, stat = 'count') => summary.metrics[metric]?.values?.[stat];
  if (walOutcomes) return {stdout: 'WAL_CHECK_RESULT ' + JSON.stringify({
    attempted: value('stage_w_attempted') ?? 0, accepted: value('stage_w_accepted') ?? 0,
    acceptedInWindow: value('stage_w_accepted_in_window') ?? 0, iterations: value('iterations') ?? 0,
    dropped: value('dropped_iterations') ?? 0, ackCount: value('stage_w_ack_ms') ?? 0,
    http429: value('wal_refused_429') ?? 0, http500: value('wal_refused_500') ?? 0, http503: value('wal_refused_503') ?? 0,
    transportByCode: Object.fromEntries(walTransportCodes
      .map(code => [code, value(`wal_transport_${code}`)] as const)
      .filter(([, total]) => total !== undefined)),
    unexpected: value('wal_unexpected_outcome') ?? 0,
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
