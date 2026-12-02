import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { registerHooks } from 'node:module';
import test, { type TestContext } from 'node:test';

export const check = <T>(value: T, checks: Record<string, (value: T) => boolean>) =>
  Object.values(checks).every(predicate => predicate(value));
export const fail = (message: string): never => { throw new Error(message); };
export const randomBytes = (length: number) => new ArrayBuffer(length);
export const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');
export const sleep = () => {};
export class Counter {}
export class Trend {}
export class SharedArray {}

const signedOut: string[] = [];
let signIns = 0;
let firstSignInProto: string;
let visibleChannels: {id: string; kind: string; visibility: string; archived: boolean}[];
const response = (status: number, body?: unknown, proto = 'HTTP/1.1') => ({
  status, json: () => body, proto, tls_version: 'tls1.3', tls_cipher_suite: 'TLS_AES_128_GCM_SHA256',
});
export default {
  get: (_url: string, params: {tags: {operation: string}}) => response(200,
    params.tags.operation === 'list_channels' ? {channels: visibleChannels} : undefined),
  post: (_url: string, _body: string, params: { tags: { operation: string } }) => {
    switch (params.tags.operation) {
      case 'invite': return response(201, { token: 'invite' });
      case 'accept_invite': return response(200);
      case 'sign_in':
        if (++signIns === 1) return response(200, { token: 'owner', identity: { organizations: [{ organization_id: 'org' }] } }, firstSignInProto);
        if (__ENV.LOAD_PROXY) return response(200, { token: 'extra-owner' }, 'HTTP/2.0');
        return response(200, { token: 'member', identity: { organizations: [] } });
      default: return assert.fail(`Unexpected operation ${params.tags.operation}`);
    }
  },
  del: (_url: string, _body: null, params: { headers: { Authorization: string } }) => {
    signedOut.push(params.headers.Authorization);
    return response(204);
  },
};

function mockK6(t: TestContext, ownerProto = 'HTTP/1.1') {
  signedOut.length = 0;
  signIns = 0;
  visibleChannels = [];
  firstSignInProto = ownerProto;
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return ['k6', 'k6/crypto', 'k6/http', 'k6/execution', 'k6/data', 'k6/metrics'].includes(specifier)
        ? { url: import.meta.url, shortCircuit: true }
        : nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  Object.assign(globalThis, { __ENV: { LOAD_EMAIL: 'owner@example.test', LOAD_PASSWORD: 'fixture' } });
  t.after(() => { Reflect.deleteProperty(globalThis, '__ENV'); });
}

test('setup revokes an invited Account Session when its membership check fails', async (t) => {
  mockK6(t);
  const { seed } = await import('./seed.ts');
  assert.throws(() => seed({ channels: 1, subscribers: 1, socketsPerSession: 1, publishMembers: 2,
    visibility: 'public', legacy: false }), { message: 'Invited Account lacks the Organization membership' });
  assert.deepEqual(signedOut, ['Bearer owner', 'Bearer member']);
});

test('throughput setup reuses all 200 public Send Channels without creating any', async t => {
  mockK6(t);
  const ids = Array.from({length: 200}, (_, i) => `existing-${i}`);
  visibleChannels = ids.map(id => ({id, kind: 'channel', visibility: 'public', archived: false}));
  Object.assign(__ENV, {LOAD_ORGANIZATION_ID: 'org', THROUGHPUT_CHANNEL_IDS: JSON.stringify(ids)});
  t.mock.method(console, 'log', () => {});
  const {setup} = await import('./throughput.ts');
  const data = setup();
  assert.deepEqual(data.channelIds, ids);
  assert.equal(data.tokens.length, 4);
});

test('reuse fails closed for invalid counts, duplicate IDs or an unavailable public Channel', async t => {
  mockK6(t);
  __ENV.LOAD_ORGANIZATION_ID = 'org';
  visibleChannels = [{id: 'public', kind: 'channel', visibility: 'public', archived: false},
    {id: 'private', kind: 'channel', visibility: 'private', archived: false},
    {id: 'archived', kind: 'channel', visibility: 'public', archived: true}];
  const {seed} = await import('./seed.ts');
  for (const [ids, error] of [
    [['public'], /configured Channel count/],
    [['public', 'public'], /configured Channel count/],
    ...['unknown', 'private', 'archived'].map(id => [['public', id], /active public Channels/] as const),
  ] as const) {
    signIns = 0;
    assert.throws(() => seed({channels: 2, subscribers: 1, socketsPerSession: 2, visibility: 'public', legacy: false,
      existingChannelIds: [...ids]}), error);
  }
});

test('setup revokes an extra Owner Account Session when its proxy transport check fails', async (t) => {
  mockK6(t);
  __ENV.LOAD_PROXY = '1';
  t.mock.method(console, 'log', () => {});
  const { seed } = await import('./seed.ts');
  assert.throws(() => seed({ channels: 1, subscribers: 2, socketsPerSession: 1,
    visibility: 'public', legacy: false }), { message: /^Proxy measurement requires HTTP\/1\.1/ });
  assert.deepEqual(signedOut, ['Bearer owner', 'Bearer extra-owner']);
});

test('setup revokes the first Owner Account Session when its proxy transport check fails', async (t) => {
  mockK6(t, 'HTTP/2.0');
  __ENV.LOAD_PROXY = '1';
  t.mock.method(console, 'log', () => {});
  const { seed } = await import('./seed.ts');
  assert.throws(() => seed({ channels: 1, subscribers: 1, socketsPerSession: 1,
    visibility: 'public', legacy: false }), { message: /^Proxy measurement requires HTTP\/1\.1/ });
  assert.deepEqual(signedOut, ['Bearer owner']);
});
