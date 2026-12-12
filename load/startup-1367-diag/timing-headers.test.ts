import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseServerTiming, readTimingHeaders } from './timing-headers.ts';

const valid = 'app;dur=10.125, pool;dur=0.2;desc="3", hold;dur=8';

test('Server-Timing decodes only the three expected metrics and the checkout count', () => {
  assert.deepEqual(parseServerTiming(valid), { appMs: 10.125, poolWaitMs: 0.2, checkouts: 3, holdMs: 8 });
  for (const invalid of [
    undefined, [valid], valid + '\n', valid + ', db;dur=1', valid + ', app;dur=1',
    valid.replace('10.125', '10.1250'), valid.replace('10.125', '-10'), valid.replace('10.125', 'Infinity'),
    valid.replace('10.125', '1e2'), valid.replace('10.125', '9'.repeat(400)),
    valid.replace('"3"', '"9007199254740992"'), valid.replace('"3"', '3'), valid.replace('"3"', '"3x"'),
    valid.replace(', hold;dur=8', ''), valid.replace('pool;dur', 'app;dur'),
  ]) {
    assert.equal(parseServerTiming(invalid), undefined);
  }
});

test('header selection rejects duplicate request ids and tracks header presence even when malformed', () => {
  const id = 'abcdef00-0000-4000-8000-000000000001';
  assert.equal(readTimingHeaders({ 'x-fukulow-request-id': id, 'server-timing': valid }).requestId, id);
  assert.equal(readTimingHeaders({ 'x-fukulow-request-id': `${id}, ${id}` }).requestId, undefined);
  assert.equal(readTimingHeaders({ 'x-fukulow-request-id': id + '\n' }).requestId, undefined);
  assert.equal(readTimingHeaders({ 'server-timing': 'malformed' }).present, true);
  assert.equal(readTimingHeaders({ cookie: 'hidden', authorization: 'hidden' }).present, false);
});
