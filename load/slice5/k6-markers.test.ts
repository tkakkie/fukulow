import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { test, type TestContext } from 'node:test';

const marker = 'SLICE5_SAMPLING';
const actions: string[] = [];
export const vu = { idInTest: 2, iterationInScenario: 0 };
export const scenario = { name: 'reader-0', startTime: 0, iterationInTest: 5 };
export const randomBytes = (length: number) => new ArrayBuffer(length);
export const check = () => true;
export const fail = assert.fail;
export class Counter { add() {} }
export class Trend { add() {} }
export class SharedArray { constructor(_name: string, load: () => unknown[]) { return load(); } }
export default {
  vu, scenario,
  get() { actions.push('get'); return { status: 500 }; },
  post() { actions.push('post'); return { status: 500 }; },
};

function mockK6(t: TestContext, env: Record<string, string>) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === 'k6' || specifier.startsWith('k6/')
        ? { url: import.meta.url, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  Object.assign(globalThis, { __ENV: { BASE_URL: 'http://unused', SLICE5_STAGE_MARKERS: '1', ...env },
    open: (path: string) => path.endsWith('/tokens.json') ? '["token"]' : JSON.stringify({
      organization: 'org', otherOrganization: 'other', reader: 'reader', channels: ['channel'], body: 'body',
      channel: 'channel', size: 1_000_000, generation: null,
    }) });
  t.mock.method(console, 'log', (message: string) => { actions.push(message); });
  actions.length = 0;
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, '__ENV');
    Reflect.deleteProperty(globalThis, 'open');
  });
}

test('closed send marks the first measured iteration on any VU once before HTTP', async t => {
  mockK6(t, { SLICE5_MODE: 'closed', SLICE5_SECONDS: '60', SLICE5_WARMUP: '30', SLICE5_CHANNELS: '1', SLICE5_VUS: '128' });
  // k6 initializes the module separately for each VU.
  const readerVU: typeof import('./send-k6.ts') = await import(new URL('./send-k6.ts?vu=2', import.meta.url).href);
  const senderVU: typeof import('./send-k6.ts') = await import(new URL('./send-k6.ts?vu=3', import.meta.url).href);
  vu.idInTest = 2;
  scenario.startTime = Date.now() - 5000;
  readerVU.reader();
  scenario.startTime = Date.now() - 45_000;
  readerVU.reader();
  readerVU.reader();
  vu.idInTest = 3;
  senderVU.send();
  senderVU.send();
  scenario.startTime = Date.now() - 95_000;
  const afterOnlyVU: typeof import('./send-k6.ts') = await import(new URL('./send-k6.ts?vu=4', import.meta.url).href);
  vu.idInTest = 4;
  afterOnlyVU.reader();
  assert.deepEqual(actions, ['get', marker, 'get', 'get', marker, 'post', 'post', 'get']);
});

test('open send emits no sampling marker when stage markers are disabled', async t => {
  mockK6(t, { SLICE5_STAGE_MARKERS: '', SLICE5_MODE: 'open', SLICE5_SECONDS: '60', SLICE5_CHANNELS: '1', SLICE5_RATE: '250' });
  const { reader } = await import('./send-k6.ts');
  scenario.iterationInTest = 0;
  reader();
  assert.deepEqual(actions, ['get']);
});

test('replay marks only the first post-warmup reader request before HTTP', async t => {
  mockK6(t, { SLICE5_ARM: 'B', SLICE5_DEPTH: 'recent', SLICE5_READERS: '4', SLICE5_WARMUPS: '10', SLICE5_REQUESTS: '250',
    SLICE5_LIMIT: '50', SLICE5_RECENT_WINDOW: '1000', SLICE5_SENDER_RATE: '20', SLICE5_SENDER_SECONDS: '60' });
  const { reader } = await import('./replay-k6.ts');
  scenario.startTime = Date.now();
  for (const k of [0, 9, 10, 11]) {
    vu.iterationInScenario = k;
    reader();
  }
  __ENV.SLICE5_STAGE_MARKERS = '';
  vu.iterationInScenario = 10;
  reader();
  assert.deepEqual(actions, ['get', 'get', marker, 'get', 'get', 'get']);
});
