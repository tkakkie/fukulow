import assert from 'node:assert/strict';
import { test } from 'node:test';
import { burstChannelIndex, cells, openChannelIndex, plan, slots } from './plan.ts';

test('formal plan runs the registered cells, block sizes and ABAB interleave', () => {
  for (const cell of cells) {
    const blocks = plan('formal').filter(block => block.cell === cell);
    assert.equal(blocks.map(block => block.arm === 'OFF' ? 'A' : 'B').join(''), cell === 'steady' ? 'ABABABAB' : 'ABAB');
    assert.ok(blocks.every(block => block.pages === 50 && block.channels === 20));
    const block = blocks[0];
    const sends = slots(block);
    if (cell === 'steady') {
      assert.equal(block.durationMs, 600_000);
      assert.equal(sends.length, 15_000);
      assert.equal(sends.filter(slot => slot.kind !== 'ordinary').length, 3000);
      assert.deepEqual(slots(block), slots(blocks[1]));
    } else if (cell === 'burst') {
      assert.equal(block.bursts, 6);
      assert.equal(sends.length, 1200);
      assert.notEqual(burstChannelIndex, openChannelIndex);
      sends.forEach((slot, i) => {
        assert.equal(slot.atMs, Math.floor(i / 200) * 60_000 + i % 200 * 5);
        assert.equal(slot.kind, 'mention');
        assert.equal(slot.channel, burstChannelIndex);
      });
    } else {
      assert.equal(block.durationMs, 300_000);
      assert.equal(sends.length, 6000);
      sends.forEach((slot, i) => {
        assert.equal(slot.atMs, Math.floor(i / 20) * 1000);
        assert.equal(slot.channel, i % 20);
      });
    }
  }
});
