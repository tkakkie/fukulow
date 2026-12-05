import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cellInvocations, cells } from './first-paint-1343-cells.ts'
import { prefetchCell } from './first-paint-prefetch-config.ts'

test('#1343 freezes the full balanced matrix and alternates arm order by cell', () => {
  assert.equal(cells.length, 27)
  assert.equal(new Set(cells.map(cell => cell.id)).size, 27)
  for (const rtt of [0, 80, 250]) {
    assert.deepEqual(cells.filter(cell => cell.rtt === rtt).map(cell => [cell.lead, cell.cancel, cell.control]), [
      [50, undefined, undefined], [100, undefined, undefined],
      [50, 'move', undefined], [50, 'leave', undefined],
      [50, undefined, 'unknown'], [50, 'move', 'unknown'], [50, 'leave', 'unknown'],
      [50, 'leave', 'hover'], [50, undefined, rtt === 0 ? 'slow-to-fast' : 'fast-to-slow'],
    ])
  }
  for (const [index, cell] of cells.entries()) {
    assert.deepEqual(cell.armOrder, index % 2 === 0 ? ['before', 'after'] : ['after', 'before'])
    if (cell.cancel) assert.equal(cell.lead, 50)
    if (cell.control === 'hover') assert.equal(cell.cancel, 'leave')
    if (cell.control === 'slow-to-fast') assert.equal(cell.rtt, 0)
    if (cell.control === 'fast-to-slow') assert.ok(cell.rtt === 80 || cell.rtt === 250)
  }
  for (const phase of ['rehearsal', 'formal'] as const) {
    assert.equal(cellInvocations(phase).length, 54)
    for (const { cell, arm, env } of cellInvocations(phase)) {
      assert.equal(env.FIRST_PAINT_SCENARIO, 'channel-first-visit')
      assert.equal(env.FIRST_PAINT_RTT_MS, String(cell.rtt))
      assert.equal(env.FIRST_PAINT_RUNS, '10')
      assert.equal(env.FIRST_PAINT_WARMUP, '12')
      assert.equal(env.FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP, 'false')
      assert.deepEqual(prefetchCell(env), { arm, intentDelayMs: cell.lead, intentCancel: cell.cancel, intentControl: cell.control })
    }
  }
})
