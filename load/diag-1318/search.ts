import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { interpolateGain, materialGain } from '../search-engines/d3r-diag/stage-s-report.ts';
import { tails } from '../search-engines/d3r-diag/stage-s-plan.ts';
import { type Risk } from '../search-engines/d3r-diag/verdict-1395.ts';
import { stageSHash } from './plan.ts';

type Point = Parameters<typeof interpolateGain>[0][number] & {
  coldMs: number | null; warmMs: number | null; risk: Risk;
};
type Cell = {cell: string; levels: Point[]};
export type Gain = ReturnType<typeof materialGain>['result'];

export function loadStageS(path: string) {
  const bytes = readFileSync(path);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), stageSHash, 'Stage S report hash mismatch');
  const report = JSON.parse(bytes.toString('utf8'));
  assert.equal(report.status, 'completed');
  assert.equal(report.r1, 'DO NOT EARLY REJECT');
  assert.ok(Array.isArray(report.cells) && report.cells.length, 'missing Stage S cells');
  const cells = report.cells as Cell[];
  for (const {levels} of cells) assert.deepEqual(levels.map(level => level.tail), tails);
  return cells;
}

function riskAt(levels: Point[], tail: number): Risk | undefined {
  const high = levels.findIndex(point => point.tail >= tail);
  const upper = levels[high];
  if (upper.tail === tail || upper.risk === levels[high - 1]?.risk) return upper.risk;
}

export function searchGain(cell: Cell, from: number, to: number): Gain {
  const left = interpolateGain(cell.levels, from), right = interpolateGain(cell.levels, to);
  if (left === 'NOT DECIDABLE' || right === 'NOT DECIDABLE') return 'NOT DECIDABLE';
  const zero = cell.levels[0];
  const timing = (gain: typeof left) => ({
    coldMs: gain.coldMs === null || zero.coldMs === null ? null : gain.coldMs + zero.coldMs,
    warmMs: gain.warmMs === null || zero.warmMs === null ? null : gain.warmMs + zero.warmMs,
  });
  const a = riskAt(cell.levels, from), b = riskAt(cell.levels, to);
  // Evaluate a risk change only when both classes are known.
  const result = materialGain({...timing(left), risk: a ?? 'SAFE'},
    {...timing(right), risk: b ?? 'AT RISK'}).result;
  const unknownTransition = from !== to && a !== 'SAFE' && (b === undefined || b === 'SAFE') && (!a || !b);
  if (result === 'NOT MATERIAL' && unknownTransition) return 'NOT DECIDABLE';
  return result;
}
