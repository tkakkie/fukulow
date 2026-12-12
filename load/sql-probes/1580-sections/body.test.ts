import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkLayout, compareLayout, emptyMutes } from './body.ts';
import { fixtureChannelIds } from './fixture.ts';

const channels = fixtureChannelIds();
const [placed, ...other] = channels;
const layout = { generation: '1', sections: [{ id: 'abc00000-0000-4000-a000-000000000000', name: 'List', channel_ids: [placed] }],
  other_channel_ids: other };
const encode = (value: unknown) => Buffer.from(JSON.stringify(value));
const base = checkLayout(encode(layout), channels, 'base');

test('W0 adds exactly the final 23 bytes and records the visible Section count', () => {
  assert.equal(base.sections, 1);
  assert.equal(Buffer.byteLength(emptyMutes), 23);
  const w0 = checkLayout(encode({ ...layout, muted_channel_ids: [] }), channels, 'W0');
  assert.equal(w0.bytes - base.bytes, 23);
  assert.equal(compareLayout(base, w0, 'W0'), undefined);
  const reordered = checkLayout(encode({ muted_channel_ids: [], ...layout }), channels, 'W0');
  assert.equal(reordered.bytes, w0.bytes);
  assert.match(compareLayout(base, reordered, 'W0')!, /23 bytes/);
});

test('W1 checks each Member’s accessible ordinary Channel set and keeps layout order', () => {
  const w1 = checkLayout(encode({ ...layout, muted_channel_ids: [...channels].reverse() }), channels, 'W1');
  assert.equal(compareLayout(base, w1, 'W1'), undefined);
  const reordered = checkLayout(encode({ ...layout, other_channel_ids: [...other].reverse(), muted_channel_ids: channels }), channels, 'W1');
  assert.match(compareLayout(base, reordered, 'W1')!, /layout content differs/);
  for (const mutes of [undefined, [], other, [...other, other[0]], [...channels, 'dm']])
    assert.throws(() => checkLayout(encode({ ...layout, muted_channel_ids: mutes }), channels, 'W1'), /expected set/);
  assert.throws(() => checkLayout(encode({ ...layout, muted_channel_ids: channels }), channels, 'W0'), /expected set/);
  assert.throws(() => checkLayout(encode({ ...layout, muted_channel_ids: [] }), channels, 'base'), /expected set/);
});

test('an incomplete or duplicate Channel in a response is a fixture mismatch', () => {
  for (const other_channel_ids of [other.slice(1), [...other.slice(1), placed]])
    assert.throws(() => checkLayout(encode({ ...layout, other_channel_ids }), channels, 'base'), /Fixture-shape mismatch/);
});
