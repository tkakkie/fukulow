import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { checkWindow, compare, needsD1b, type Result } from './judge.ts';
import { preflightPlan, schedule, type Rate, type Window } from './plan.ts';

export type Binding = {revision: string; image: string; fixture: string; stageS: string};

export function pending(windows: Result[]) {
  const base = schedule();
  const baseRows = windows.slice(0, base.length);
  const requirePrefix = (rows: Result[], planned: Window[]) => {
    assert.deepEqual(rows.map(({arm, rate, repeat}) => ({arm, rate, repeat})),
      planned.slice(0, rows.length).map(({arm, rate, repeat}) => ({arm, rate, repeat})), 'missing or out-of-order completed window');
    rows.forEach(row => checkWindow(row));
  };
  requirePrefix(baseRows, base);
  if (baseRows.length < base.length) return {left: base.slice(baseRows.length), extra: false};
  const comparison = compare(baseRows, false);
  const extra = needsD1b(comparison.map(row => row.candidates.find(candidate => candidate.arm === 'D1a')!.cost));
  const extras = windows.slice(base.length);
  const extension = extra ? schedule(true) : [];
  requirePrefix(extras, extension);
  return {left: extension.slice(extras.length), extra};
}

export function selectRate(left: Window[], rate?: Rate) {
  if (rate === undefined) return left;
  assert.equal(left[0]?.rate, rate, 'resume at the next registered rate');
  const next = left.findIndex(row => row.rate !== rate);
  return next < 0 ? left : left.slice(0, next);
}

export function sessionInput(path: string, sha: string, binding: Binding): Result[] {
  const raw = readFileSync(path);
  assert.equal(createHash('sha256').update(raw).digest('hex'), sha, 'previous Stage W results hash mismatch');
  const result = JSON.parse(raw.toString('utf8'));
  assert.deepEqual(result.binding, binding, 'previous Stage W inputs differ');
  assert.ok(Array.isArray(result.windows) && result.windows.length > 0, 'previous Stage W windows missing');
  assert.ok(pending(result.windows).left.length, 'previous Stage W session already completed all windows');
  return result.windows;
}

export function preflightInput(path: string, binding: Binding & {walBudget: number}) {
  const raw = readFileSync(path);
  const required = 'completed preflight receipt for these Stage W inputs required';
  assert.deepEqual(JSON.parse(raw.toString('utf8')), {binding, preflight: preflightPlan}, required);
  const statusPath = join(dirname(path), 'status.json');
  assert.ok(existsSync(statusPath), required);
  assert.deepEqual(JSON.parse(readFileSync(statusPath, 'utf8')), {
    label: 'NOT EVIDENCE', status: 'timed preflight completed', receiptSha256: createHash('sha256').update(raw).digest('hex'),
  }, required);
}
