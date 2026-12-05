import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';
import type { Step } from './plan.ts';

export const check = () => true;
export const fail = (message: string): never => { throw new Error(message); };
export const randomBytes = (length: number) => new ArrayBuffer(length);
const samples: { metric: string; value: number; tags?: Record<string, string> }[] = [];
export class Counter {
  private metric: string;
  constructor(metric: string) { this.metric = metric; }
  add(value: number, tags?: Record<string, string>) { samples.push({ metric: this.metric, value, tags }); }
}
export class Trend extends Counter {}
export class WebSocket {}
export class SharedArray {
  constructor(_name: string, load: () => unknown[]) { return load(); }
}
const scenario = { name: 'send', iterationInTest: 0, startTime: 1 };
const requests: Record<string, string>[] = [];
const timeouts: string[] = [];
let moveOperation: string | undefined;
let moveDestination: string | undefined;
const record = (request: { headers: Record<string, string>; timeout: string }) => {
  requests.push(request.headers);
  timeouts.push(request.timeout);
  const status = scenario.name === 'send' ? 0 : scenario.name === 'move' ? 503 : 200;
  const timeout = scenario.name === 'send' && scenario.iterationInTest === 0;
  return { status, error_code: timeout ? 1050 : 0, error: status === 0 && !timeout ? 'GET fixture: context canceled' : '',
    timings: { duration: 50 }, json: () => ({ channels: ['channel'], topics: Array(50).fill({}) }) };
};
export default {
  scenario,
  get: (_: string, request: Parameters<typeof record>[0]) => record(request),
  post: (_: string, body: string, request: Parameters<typeof record>[0]) => {
    if (scenario.name === 'move') {
      const input = JSON.parse(body);
      moveOperation = input.operation_id;
      moveDestination = input.topic_id;
    }
    return record(request);
  },
};

function mockK6(t: TestContext) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === 'k6' || specifier.startsWith('k6/')
        ? { url: import.meta.url, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const step: Step = { part: 'D', size: 100, round: 1, arm: 'move' };
  const environment: Record<string, string> = { MOVE_STEP: JSON.stringify(step), MOVE_DIAGNOSTIC: '1', MOVE_REHEARSAL: '1',
    REQUEST_TIMEOUT_SECONDS: '17' };
  Object.assign(globalThis, {
    __ENV: environment,
    open: (path: string) => path === '/fixture/tokens.json' ? '["send-token"]' : JSON.stringify({
      organization: 'org', otherOrganization: 'other', reader: 'reader-token', owner: 'owner-token', channels: ['channel'],
      chain: { channel: 'channel', version: 1, topics: ['source', 'destination'] },
    }),
  });
  t.after(() => {
    Reflect.deleteProperty(globalThis, '__ENV');
    Reflect.deleteProperty(globalThis, 'open');
  });
  return environment;
}

test('diagnostic MOVE_SEND_RATE changes only the send scenario rate', async t => {
  const environment = mockK6(t);
  delete environment.MOVE_REHEARSAL;
  const recorded: typeof import('./workload-k6.ts') = await import(new URL('./workload-k6.ts?default-rate', import.meta.url).href);
  environment.MOVE_SEND_RATE = '160';
  const calibrated: typeof import('./workload-k6.ts') = await import(new URL('./workload-k6.ts?calibrated-rate', import.meta.url).href);
  const defaults = recorded.options.scenarios!;
  assert.deepEqual(Object.keys(defaults).sort(), ['channels', 'move', 'reader', 'send', 'topic0', 'topic1', 'topic2', 'topic3']);
  assert.equal(defaults.send.executor, 'constant-arrival-rate');
  assert.equal(defaults.send.rate, 250);
  assert.equal(defaults.send.preAllocatedVUs, 250);
  assert.equal(defaults.send.maxVUs, 2000);
  assert.deepEqual(calibrated.options.scenarios, { ...defaults, send: { ...defaults.send, rate: 160 } });
});

test('k6 validates the diagnostic send rate and ignores the override in smoke and formal runs', async t => {
  const environment = mockK6(t);
  delete environment.MOVE_REHEARSAL;
  environment.MOVE_SEND_RATE = '251';
  await assert.rejects(import(new URL('./workload-k6.ts?invalid-rate', import.meta.url).href), /Use --send-rate 50\.\.250/);

  environment.MOVE_SEND_RATE = '160';
  environment.MOVE_SMOKE = '1';
  const smoke: typeof import('./workload-k6.ts') = await import(new URL('./workload-k6.ts?smoke-rate', import.meta.url).href);
  const smokeSend = smoke.options.scenarios?.send;
  assert.equal(smokeSend?.executor, 'constant-arrival-rate');
  assert.equal(smokeSend.rate, 4);

  delete environment.MOVE_SMOKE;
  environment.MOVE_DIAGNOSTIC = '0';
  const formal: typeof import('./workload-k6.ts') = await import(new URL('./workload-k6.ts?formal-rate', import.meta.url).href);
  const formalSend = formal.options.scenarios?.send;
  assert.equal(formalSend?.executor, 'constant-arrival-rate');
  assert.equal(formalSend.rate, 250);
});

test('diagnostic summary uses the configured scenario names after k6 replaces scenarios', async (t) => {
  mockK6(t);
  const { handleSummary, options } = await import('./workload-k6.ts');
  Object.assign(options, { scenarios: {
    getFullExecutionRequirements() {},
    getSortedConfigs() {},
    unmarshalJSON() {},
    validate() {},
  } });
  const { stdout } = handleSummary({ metrics: {
    'dropped_iterations{scenario:reader}': { values: { count: 0 } },
    'dropped_iterations{scenario:send}': { values: { count: 15 } },
    'dropped_iterations{scenario:move}': { values: { count: 2 } },
    'dropped_iterations{scenario:channels}': { values: { count: 3 } },
    'dropped_iterations{scenario:topic0}': { values: { count: 4 } },
    'dropped_iterations{scenario:topic1}': { values: { count: 5 } },
    'dropped_iterations{scenario:topic2}': { values: { count: 6 } },
  } });
  const summary = JSON.parse(stdout.slice('MOVE_RESULT '.length));
  assert.deepEqual(summary.scenarioDrops,
    { reader: 0, send: 15, move: 2, channels: 3, topic0: 4, topic1: 5, topic2: 6, topic3: null });
  assert.deepEqual(summary.requestTimeoutMs, { send: 10_000, move: 17_000, reader: 17_000, channels: 17_000, topics: 17_000 });
});

test('diagnostic dispatch and outcomes carry the HTTP ID for every lane, while formal requests omit it', async (t) => {
  const environment = mockK6(t);
  const diagnostic: typeof import('./workload-k6.ts') = await import(new URL('./workload-k6.ts?diagnostic', import.meta.url).href);
  for (const lane of ['send', 'move', 'reader', 'channels', 'topics'] as const) {
    scenario.name = lane === 'topics' ? 'topic0' : lane;
    diagnostic[lane]();
  }
  scenario.name = 'send';
  scenario.iterationInTest = 1;
  diagnostic.send();
  const ids = requests.map(headers => headers['X-Move-Diagnostic-Id']);
  assert.deepEqual(ids, ['send-0', 'move-0', 'reader-0', 'channels-0', 'topic0-0', 'send-1'].map(suffix => `D-100-r1-move-${suffix}`));
  assert.deepEqual(samples.filter(sample => sample.metric === 'move_request_dispatch').map(sample => sample.tags?.diagnostic_id), ids);
  const outcomes = samples.filter(sample => sample.metric === 'move_request_outcome_ms');
  assert.deepEqual(outcomes.map(sample => [sample.tags?.diagnostic_id, sample.tags?.status, sample.tags?.terminal, sample.value]),
    ids.map((id, i) => [id, ['0', '503', '200', '200', '200', '0'][i],
      ['timeout', 'response', 'response', 'response', 'response', 'cancelled'][i], 50]));
  assert.equal(requests[0].Authorization, 'Bearer send-token');
  assert.equal(requests[0]['X-Load-Client-IP'], '10.0.0.0');
  assert.deepEqual(timeouts, ['10s', '17s', '17s', '17s', '17s', '10s']);
  assert.match(moveOperation ?? '', /^[0-9a-f-]{36}$/);
  assert.equal(outcomes[1].tags?.move_operation_id, moveOperation);
  assert.equal(outcomes[1].tags?.move_accepted, 'false');
  assert.equal(moveDestination, 'destination');
  assert.equal(outcomes[1].tags?.move_destination_topic_id, moveDestination);
  assert.equal(outcomes.filter(sample => sample.tags?.move_operation_id !== undefined).length, 1);

  environment.MOVE_DIAGNOSTIC = '0';
  const formal: typeof import('./workload-k6.ts') = await import(new URL('./workload-k6.ts?formal', import.meta.url).href);
  formal.send();
  assert.equal(Object.hasOwn(requests.at(-1)!, 'X-Move-Diagnostic-Id'), false);
  assert.equal(samples.filter(sample => sample.metric === 'move_request_dispatch' || sample.metric === 'move_request_outcome_ms').length, 12);
});
