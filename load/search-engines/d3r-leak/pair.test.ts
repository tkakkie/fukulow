import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { expectedTermRows, hit, positiveControl, visible, type ArmFixture, type Pair } from './arms.ts';
import { queries, smoke, type Design } from './design.ts';
import { options, smokeLabel } from './options.ts';

const planRows = new Map<string, {driving: number; page: number}>();

export function database(_client: string, name: string) {
  return {app: (sql: string) => {
    if (sql.includes('generic_plans')) {
      const {driving, page} = planRows.get(name) ?? {driving: 2, page: 1};
      const lookup = (rows: number) => ({'Node Type': 'Index Only Scan', 'Index Name': 'message_search_terms_lookup',
        'Actual Rows': rows, 'Actual Loops': 1});
      const explain = [{Plan: {'Node Type': 'Limit', Plans: [
        {'Node Type': 'Limit', 'Subplan Name': 'CTE driving', Plans: [lookup(driving)]},
        lookup(page),
      ]}}];
      return `scope-context\n${JSON.stringify(explain)}\n[1,0,"repeatable read","on","2s","force_generic_plan"]`;
    }
    if (sql.includes('PREPARE')) return `scope-context\n${hit}|at`;
    return JSON.stringify([visible, true, queries.Q4]);
  }};
}

export const clone = database;
export const rlsAssertions = () => ({});
export const readFixture = (_owner: unknown, _arm: ArmFixture, design: Design) => ({messages: design.messages, fingerprint: 'same'});
export const seedArm = (_db: unknown, _engine: string, arm: ArmFixture, design: Design) =>
  ({termRows: expectedTermRows(arm, design.messages)});

test('smoke checks every positive-control pair before sampling and saves separate planted costs', async t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-leak-pair-'));
  t.after(() => rmSync(out, {recursive: true, force: true}));
  const entry = new URL('./pair.ts', import.meta.url);
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return context.parentURL === entry.href && (specifier === './cluster.ts' || specifier === './fixture.ts')
        ? {url: import.meta.url, shortCircuit: true}
        : nextResolve(specifier, context);
    },
  });
  t.after(() => hooks.deregister());
  const {runPair} = await import('./pair.ts');
  const {ks} = options(['--smoke', `--out=${out}`]);
  const beforeSamples = new Error('stop before sampling');
  const run = (k: number, extraPageRows: number) => {
    const pair: Pair = {...positiveControl(k), id: `P-${k}`};
    planRows.set(`leak_p_${k}_many`, {driving: 2 + 2 * k, page: 1 + extraPageRows});
    return runPair('test', pair, ['few'], smoke, 1, out, {page: '', engine: ''},
      () => {}, () => { throw beforeSamples; }, smokeLabel);
  };
  const readCost = (k: number) => JSON.parse(readFileSync(join(out, `leak_p_${k}`, 'planted-cost.json'), 'utf8'));

  for (const k of ks) {
    await assert.rejects(run(k, k), error => error === beforeSamples);
  }
  for (const k of ks) assert.deepEqual(readCost(k), {few: 1, many: 1 + k, k});

  const k = 64;
  await assert.rejects(run(k, 0), /not on the page path/);
  assert.deepEqual(readCost(k), {few: 1, many: 1, k});
});
