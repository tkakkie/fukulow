import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

const counters = new Map<string, number>();
export class Counter {
  private readonly name: string;
  constructor(name: string) { this.name = name; }
  add(value: number) { counters.set(this.name, (counters.get(this.name) ?? 0) + value); }
}
export class Trend extends Counter {}
export class SharedArray {
  constructor(_name: string, read: () => string[]) { return read(); }
}
export const check = () => true;
export const fail = assert.fail;
export const randomBytes = (length: number) => new ArrayBuffer(length);
const error = 'context canceled\n"' + 'x'.repeat(200);
export default {
  scenario: {iterationInTest: 1, startTime: 1},
  post: () => ({status: 0, error_code: 1000, error}),
};

test('WAL Send logs one bounded error per VU and counts every unexpected outcome', async t => {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === 'k6' || specifier.startsWith('k6/')) return {url: import.meta.url, shortCircuit: true};
      return nextResolve(specifier, context);
    },
  });
  const input = {organization: 'org', channels: ['channel'], rate: 1, seconds: 1, walArrivalMs: 1000};
  Object.assign(globalThis, {
    __ENV: {STAGE_W_TOKEN: 'fixture-token'},
    open: (path: string) => path === '/bodies.json' ? '["body"]' : JSON.stringify(input),
  });
  t.after(() => {
    hooks.deregister();
    Reflect.deleteProperty(globalThis, '__ENV');
    Reflect.deleteProperty(globalThis, 'open');
  });
  const log = t.mock.method(console, 'log', () => {});
  const firstVU = (await import('./send-k6.ts')).default;
  const secondVU: typeof import('./send-k6.ts') = await import(new URL('./send-k6.ts?vu=2', import.meta.url).href);
  firstVU();
  firstVU();
  secondVU.default();
  secondVU.default();
  assert.equal(counters.get('wal_unexpected_outcome'), 4);
  const expected = `WAL_UNEXPECTED_OUTCOME status=0 error_code=1000 error=${JSON.stringify(error.slice(0, 200))}`;
  assert.deepEqual(log.mock.calls.map(call => call.arguments), [[expected], [expected]]);
});
