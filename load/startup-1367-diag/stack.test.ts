import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './plan.ts';
import { digestReference } from './stack.ts';

test('pinned base images are inspected by name@digest, dropping the tag', () => {
  const digest = 'sha256:' + 'a'.repeat(64);
  assert.equal(digestReference(`postgres:18.7@${digest}`), `postgres@${digest}`);
  assert.equal(digestReference(`caddy@${digest}`), `caddy@${digest}`);
  assert.equal(digestReference(`registry.example:5000/team/caddy:2.11.9@${digest}`), `registry.example:5000/team/caddy@${digest}`);
  for (const bad of ['postgres:18.7', `postgres:18.7@sha256:${'a'.repeat(63)}`, `postgres@md5:${'a'.repeat(64)}`])
    assert.throws(() => digestReference(bad), /not name\[:tag\]@sha256/);
  for (const image of [config.postgres, config.caddy]) assert.match(digestReference(image), /^[a-z]+@sha256:[0-9a-f]{64}$/);
});
