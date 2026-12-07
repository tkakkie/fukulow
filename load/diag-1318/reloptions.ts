import assert from 'node:assert/strict';
import { arms, type Arm } from './plan.ts';

export const terms = 'public.message_search_terms';
export const optionsSql = `SELECT coalesce(to_json(reloptions), '[]'::json) FROM pg_class WHERE oid = '${terms}'::regclass`;
const reset = [...new Set(Object.values(arms).flatMap(options => Object.keys(options)))];

export function checkReloptions(arm: Arm, actual: unknown) {
  assert.ok(Array.isArray(actual) && actual.every(x => typeof x === 'string'), 'unreadable reloptions');
  assert.ok(!actual.includes('autovacuum_enabled=false'), 'autovacuum_enabled=false on clone');
  assert.deepEqual(actual.toSorted(), Object.entries(arms[arm]).map(([k, v]) => `${k}=${v}`).sort(), 'reloption mismatch');
}

export function applyReloptions(sql: (query: string) => string, clone: string, arm: Arm) {
  assert.match(clone, /^stage_w_[a-f0-9]{32}$/);
  const opts = Object.entries(arms[arm]).map(([key, value]) => `${key}=${value}`);
  sql(`BEGIN; SELECT 1/(current_database()='${clone}')::int;
    ALTER TABLE ${terms} RESET (autovacuum_enabled, ${reset.join(',')});
    ${opts.length ? `ALTER TABLE ${terms} SET (${opts.join(',')});` : ''} COMMIT;`);
  checkReloptions(arm, JSON.parse(sql(optionsSql)));
}
