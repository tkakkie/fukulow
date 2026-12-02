// The slice 5 sender without concurrent reader/retry traffic.
import execution from 'k6/execution';
import { SharedArray } from 'k6/data';
import type { Options } from 'k6/options';
import { publish, uuid } from '../../seed.ts';

const data = JSON.parse(open('/fixture/data.json')) as { organization: string; channel: string; body: string };
const tokens = new SharedArray<string>('probe members', () => JSON.parse(open('/fixture/tokens.json')));
const duration = `${__ENV.PROBE_SECONDS}s`, rate = Number(__ENV.PROBE_RATE);
if (!Number.isSafeInteger(rate) || rate < 0 || !data.channel || !tokens.length)
  throw new Error('DIAGNOSTIC invalid client configuration');

export const options: Options = {
  scenarios: { send: rate
    ? { executor: 'constant-arrival-rate', rate, timeUnit: '1s', duration, preAllocatedVUs: 24, maxVUs: 128, gracefulStop: '11s' }
    : { executor: 'constant-vus', vus: 1, duration, gracefulStop: '11s' } },
};

export default function send() {
  const iteration = execution.scenario.iterationInTest;
  if (iteration === 0) console.log('DIAGNOSTIC_515_SEND_STARTED');
  const member = iteration % tokens.length, key = uuid();
  const started = Date.now() - execution.scenario.startTime;
  const r = publish(__ENV.BASE_URL, data.organization, data.channel, tokens[member], member,
    { client_message_id: key, body: data.body }, '515-send');
  console.log(`DIAGNOSTIC_515_SEND_ATTEMPT ${JSON.stringify({
    iteration, key, startedMs: started, elapsedMs: r.timings.duration, status: r.status,
    ...(r.status === 201
      ? { id: r.json('id'), responseKey: r.json('client_message_id') }
      : { errorCode: r.error_code, retryAfter: r.headers['Retry-After'], error: r.body }),
  })}`);
}

export function handleSummary(summary: { metrics: Record<string, { values: Record<string, number> }> }) {
  return { stdout: `DIAGNOSTIC_515_SEND_CLIENT ${JSON.stringify({
    iterations: summary.metrics.iterations?.values.count ?? 0, dropped: summary.metrics.dropped_iterations?.values.count ?? 0,
  })}\n` };
}
