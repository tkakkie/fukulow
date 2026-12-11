import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkBody, compareBody, filledDescription, nullDescriptionBytes } from './body.ts';

const fixtureA = { channels: ['aaaa'], generation: 'aaaa' };
const fixtureB = { channels: ['bbbb'], generation: 'bbbb' };
function body(f: typeof fixtureA, description?: string | null, unread_count = 1) {
  return Buffer.from(JSON.stringify({ history_generation: f.generation, channels: [
    { name: 'load-0', id: f.channels[0], history_generation: f.generation, description, unread_count },
  ] }));
}

test('W0 is exactly 19 decoded bytes per Channel and only fixture IDs are normalized', () => {
  const baseline = checkBody(body(fixtureA), fixtureA, 'base');
  const w0 = checkBody(body(fixtureB, null), fixtureB, 'W0');
  assert.equal(nullDescriptionBytes, 19);
  assert.equal(w0.bytes - baseline.bytes, 19);
  assert.equal(compareBody(baseline, w0, 'W0', 1), undefined);
  assert.match(compareBody(baseline, { ...w0, bytes: w0.bytes + 1 }, 'W0', 1)!, /19 bytes/);
  assert.match(compareBody(baseline, checkBody(body(fixtureB, null, 2), fixtureB, 'W0'), 'W0', 1)!, /List content/);
  assert.throws(() => checkBody(body(fixtureA), fixtureB, 'base'), /generation/);
  assert.throws(() => checkBody(body(fixtureB), { ...fixtureB, channels: ['oops'] }, 'base'), /identity/);
  assert.throws(() => checkBody(body(fixtureB), fixtureB, 'W0'), /is not null/);
  assert.throws(() => checkBody(body(fixtureB, null), fixtureB, 'base'), /has a description/);
});

test('W1 counts Unicode scalars and the fill uses 1000 UTF-8 bytes per Channel', () => {
  assert.equal(filledDescription.length, 500);
  assert.equal(Buffer.byteLength(filledDescription), 1000);
  assert.equal([...filledDescription].length, 250);
  const baseline = checkBody(body(fixtureA), fixtureA, 'base');
  const w1 = checkBody(body(fixtureB, filledDescription), fixtureB, 'W1');
  assert.equal(w1.bytes - baseline.bytes, 1017);
  assert.equal(compareBody(baseline, w1, 'W1', 1), undefined);
  assert.throws(() => checkBody(body(fixtureB, '🦉'.repeat(125)), fixtureB, 'W1'), /250 Unicode scalars/);
  assert.throws(() => checkBody(body(fixtureB, '🦉'.repeat(251)), fixtureB, 'W1'), /250 Unicode scalars/);
  assert.throws(() => checkBody(body(fixtureB, '\uD800'.repeat(250)), fixtureB, 'W1'), /250 Unicode scalars/);
});
