import assert from 'node:assert/strict';
import { test } from 'node:test';
import { blockSlots, impactSlots, peakSlot, scale, steadySlots, targetCapacity } from './workload.ts';
import { fixtureSql } from './fixture.ts';
import { operations } from './plan.ts';
import { replayOperations } from './replay-arm.ts';
import { waitEdgesMs } from './decisions.ts';
import { replayRatio } from './judge.ts';

test('fixtures contain the exact requested count and reserve one owned Message per planned mutation', () => {
  for (const smoke of [false, true]) {
    const profile = scale(smoke);
    assert.equal(profile.messages, smoke ? 120 : 1_000_000);
    const rows = targetCapacity(profile);
    const capacity = new Map(rows.map(({kind, channel, member, count}) => [`${kind}/${channel}/${member}`, count]));
    const peak = Array.from({length: profile.peak.count}, (_, i) => peakSlot(profile, 'edit', i));
    for (const [kind, slots] of [
      ['typical', operations.flatMap(op => blockSlots(profile, 'typical', op))],
      ['maximum', operations.flatMap(op => blockSlots(profile, 'maximum', op))],
      ['typical', impactSlots(profile, true)], ['maximum', steadySlots(profile)], ['maximum', peak], ['expansion', peak],
    ] as const) {
      const left = new Map(capacity);
      for (const slot of slots) {
        if (slot.operation === 'send') continue;
        const key = `${kind}/${slot.channel}/${slot.member}`;
        const count = left.get(key) ?? 0;
        assert.ok(count > 0, key);
        left.set(key, count - 1);
      }
    }
    const filler = profile.messages - rows.reduce((sum, row) => sum + row.count, 0);
    assert.ok(filler > 0);
    const uid = (i: number) => `10000000-0000-0000-0000-${String(i).padStart(12, '0')}`;
    const sql = fixtureSql(uid(0), Array.from({length: profile.channels}, (_, i) => uid(i + 1)), profile);
    assert.ok(sql.includes(`generate_series(0,${filler - 1})`));
    assert.match(sql, /public\.fukulow_search_terms\(body\)/);
    assert.match(sql, /INSERT INTO channel_message_sequences/);
    assert.throws(() => fixtureSql('invalid', [uid(1)], profile));
  }
});

test('G4a has one lane per Channel and deals exactly two operations per Member', () => {
  const profile = scale(false), use = new Map<number, number>();
  for (let i = 0; i < profile.peak.count; i++) {
    const slot = peakSlot(profile, 'edit', i);
    assert.equal(slot.channel, i % profile.peak.inFlight);
    use.set(slot.member, (use.get(slot.member) ?? 0) + 1);
  }
  assert.equal(use.size, 1000);
  assert.ok([...use.values()].every(n => n === 2));
});

test('G6 uses the approved replay mix and keeps the tiny smoke mix', () => {
  const formal = replayOperations(1000, true, false);
  assert.deepEqual(operations.map(operation => formal.filter(row => row === operation).length), [667, 238, 95]);
  for (const positions of [999, 1001]) assert.throws(() => replayOperations(positions, true, false), /replay mix/);
  assert.deepEqual(replayOperations(4, false, true), ['send', 'send', 'send', 'send']);
  assert.deepEqual(replayOperations(4, true, true), ['send', 'edit', 'delete', 'send']);
  assert.deepEqual(waitEdgesMs, [0.1, 0.5, 1, 5, 10, 25, 50, 100, 500, 1000, 5000]);
  assert.deepEqual([109.99, 110, 110.01].map(mixed => replayRatio(100, mixed)), ['PASS', 'PASS', 'FAIL']);
  assert.equal(replayRatio(100, undefined), 'NOT EVALUATED');
});
