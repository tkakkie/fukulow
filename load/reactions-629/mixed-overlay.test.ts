import assert from 'node:assert/strict';
import test from 'node:test';
import { config, type Arm } from './config.ts';
import { mixedOverlay, mixedPages, verifyMixedPages, type MixedPage } from './mixed-overlay.ts';

const channels = config.replay.cursorSchedule.expanded.channels.map((name, index) => ({ name, id: String(index), tail: 1000 }));
const read = (arm: Arm) => async (page: MixedPage) =>
  mixedOverlay(arm, page.channel.name).slice(200 - page.depth, 200 - page.depth + page.limit)
    .map((kind, index) => ({ seq: page.afterSeq + 1 + index, kind }));

test('balances every scheduled page at each surface limit in A and matches B cursors', async () => {
  const a = await verifyMixedPages('A', channels, read('A'));
  const b = await verifyMixedPages('B', channels, read('B'));
  assert.equal(a.seed, 'PREREG-629-v1');
  assert.equal(a.pages.length, channels.length * 4);
  assert.deepEqual(a.pages.map(({ reactions, ...page }) => {
    assert.equal(reactions, page.limit / 2);
    return { ...page, reactions: 0 };
  }), b.pages);
  assert.equal(a.sha256, (await verifyMixedPages('A', channels.slice().reverse(), read('A'))).sha256);
  assert.notEqual(a.sha256, b.sha256);
});

test('rejects a globally balanced tail with uneven scheduled pages or a position gap', async () => {
  await assert.rejects(verifyMixedPages('A', channels, async page =>
    (await read('A')(page)).map(position => ({ ...position, kind: position.seq <= 900 ? 'reaction' : 'create' }))),
  /fixture mismatch/);
  await assert.rejects(verifyMixedPages('A', channels, async page => (await read('A')(page)).slice(1)), /fixture mismatch/);
  assert.throws(() => mixedPages(channels.slice(1)), /distinct Channel case/);
});

test('the seeded overlay balances even windows at both cursor parities', () => {
  const overlay = mixedOverlay('A', channels[0].name);
  for (let start = 0; start <= overlay.length - 50; start++) {
    assert.equal(overlay.slice(start, start + 50).filter(kind => kind === 'reaction').length, 25);
  }
});
