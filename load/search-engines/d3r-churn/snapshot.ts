import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { benchmark, save, SqlStatementTimeoutError } from '../bench.ts';
import { fullySampled } from '../d3r/acceptance.ts';
import { allPages, explainPage, prepare, type Sql } from '../d3r/engine.ts';
import { productionPath } from '../d3r/path.ts';
import type { WarmupError } from '../d3r/run.ts';
import { timeQuery } from '../d3r/timing.ts';
import { base, db, full, queries } from './design.ts';
import { heap, lookup, maintenance, parseSample, sampleSql } from './sampler.ts';
import type { SnapshotId } from './sequence.ts';
import { SessionError, withSession } from './session.ts';
import { termStorage } from './term-storage.ts';
import { warmupPlan, withWarmupPlans, type WarmupPlan } from './warmup-plans.ts';

const physicalSql = `SELECT jsonb_build_object(
  'heap', (SELECT to_jsonb(t) FROM pgstattuple('${heap}') t),
  'lookup', (SELECT to_jsonb(i) FROM pgstatindex('${lookup}') i),
  'maintenance', (SELECT to_jsonb(i) FROM pgstatindex('${maintenance}') i),
  'visibility', (SELECT to_jsonb(v) || jsonb_build_object('heap_pages',
    pg_relation_size('${heap}') / current_setting('block_size')::bigint)
    FROM pg_visibility_map_summary('${heap}') v));`;

type Physical = {
  heap: {dead_tuple_percent: number; free_percent: number};
  lookup: {avg_leaf_density: number; leaf_fragmentation: number};
  maintenance: {avg_leaf_density: number; leaf_fragmentation: number};
  visibility: {all_visible: number; all_frozen: number; heap_pages: number};
};
type PlanNode = {'Node Type': string; 'Index Name'?: string; 'Heap Fetches'?: number; Plans?: PlanNode[]};
const percentage = (value: number) => Number.isFinite(value) && value >= 0 && value <= 100;

export function physical(raw: string) {
  const result: Physical = JSON.parse(raw);
  const {heap, lookup, maintenance, visibility} = result;
  assert.ok([heap?.dead_tuple_percent, heap?.free_percent, lookup?.avg_leaf_density, lookup?.leaf_fragmentation,
    maintenance?.avg_leaf_density, maintenance?.leaf_fragmentation].every(percentage), 'Missing tuple or index statistics');
  assert.ok(visibility && [visibility.all_visible, visibility.all_frozen, visibility.heap_pages].every(Number.isSafeInteger) &&
    visibility.all_frozen >= 0 && visibility.all_visible >= visibility.all_frozen &&
    visibility.heap_pages >= visibility.all_visible, 'Missing visibility evidence');
  return {...result, allVisibleShare: visibility.heap_pages ? visibility.all_visible / visibility.heap_pages : null};
}

export function heapFetches(node: PlanNode): number[] {
  assert.ok(typeof node?.['Node Type'] === 'string', 'Missing generic plan node');
  const children = (node.Plans ?? []).flatMap(heapFetches);
  if (node['Node Type'] !== 'Index Only Scan' || node['Index Name'] !== 'message_search_terms_lookup') return children;
  const fetches = node['Heap Fetches'];
  assert.ok(typeof fetches === 'number' && Number.isSafeInteger(fetches) && fetches >= 0, 'Missing heap fetch evidence');
  return [fetches, ...children];
}

function searchGroups(sql: (text: string, label?: string) => Promise<string>, prefix = ''): Sql {
  return text => {
    const label = /^EXECUTE d3r_page\(/.test(text) ? 'execute page' :
      text.startsWith('EXPLAIN ') ? 'explain page' :
        text.startsWith('BEGIN ') ? 'start transaction, resolve scopes and normalize' : 'commit';
    return sql(text, prefix + label);
  };
}

const measure: typeof benchmark = async (container, database, script, dest, transactions, clients) => {
  // The shared helper writes the script and transcript beside the latency logs.
  const scratch = mkdtempSync(join(tmpdir(), 'churn-pgbench-'));
  const run = join(scratch, basename(dest));
  try {
    const metrics = await benchmark(container, database, script, run, transactions, clients);
    cpSync(run, dest, {recursive: true});
    return metrics;
  } catch (error) {
    if (error instanceof SqlStatementTimeoutError) throw error;
    throw new Error('Search pgbench did not produce a complete latency sample');
  } finally {
    rmSync(scratch, {recursive: true, force: true});
  }
};

type WarmupSqlError = {sweep: number; query: string; statement: string; group: string | undefined;
  sqlstate: string | null; elapsedMs: number; reason: SessionError['diagnostic']['reason']};

export async function warmSearch(container: string, dir: string, stage: string, page: string, session = withSession) {
  const errors: (WarmupError | WarmupSqlError)[] = [];
  try {
    for (let sweep = 1; sweep <= base.performance.warmupSweeps; sweep++) {
      for (const [query, raw] of queries) {
        await session(container, db, true, `${stage}: warm-up ${query} sweep ${sweep}`, async app => {
          const sql: typeof app = async (statement, group) => {
            try { return await app(statement, group); }
            catch (error) {
              if (error instanceof SessionError) {
                errors.push({sweep, query, statement, group, sqlstate: error.diagnostic.sqlstate ?? null,
                  elapsedMs: error.elapsedMs, reason: error.diagnostic.reason});
              }
              throw error;
            }
          };
          await sql(prepare(page), 'prepare page');
          const {paginationError} = await allPages(searchGroups(sql), [1, 2], raw, {}, true);
          if (paginationError) errors.push({sweep, query, paginationError});
        });
      }
    }
  } finally {
    save(`${dir}/warmup.json`, errors);
  }
  assert.equal(errors.length, 0, `${stage}: Search warm-up did not return a valid page`);
}

async function search(container: string, dir: string, stage: string, smoke: boolean, page: string) {
  // The 1M round warms one first page of each accepted query before collecting latency.
  await warmSearch(container, dir, stage, page);
  if (smoke) return {untimedQueries: queries.map(([query]) => query)};
  const latencies = [];
  for (const [query, raw] of queries) {
    const result = await timeQuery(container, db, page, query, raw, false, `${dir}/${query}`, full.transactions, full.clients, measure);
    assert.ok(fullySampled(result), `${stage}: Incomplete search samples for ${query}`);
    latencies.push(result);
  }
  const plans = await withSession(container, db, true, `${stage}: EXPLAIN`, async app => {
    await app(prepare(page), 'prepare page');
    const results = [];
    for (const [query, raw] of queries) {
      const plan = await explainPage(searchGroups(app, `${query}: `), raw);
      results.push({query, lookupExecuted: plan.searchIndex, lookupHeapFetches: heapFetches(plan.explain[0].Plan)});
    }
    return results;
  });
  return {latencies, plans, worstP95Ms: Math.max(...latencies.map(result => 'p95' in result ? result.p95 : NaN))};
}

export type SnapshotDiagnostics = {storage?: Awaited<ReturnType<typeof termStorage>> | {status: 'error'}; warmupPlans: WarmupPlan[]};

export async function capture(container: string, destination: string, id: SnapshotId, smoke: boolean,
  diagnostics?: SnapshotDiagnostics, w0Blocks?: number) {
  const stage = `${id} snapshot`;
  const dir = `${destination}/${id.replaceAll(' ', '-').toLowerCase()}`;
  mkdirSync(dir);
  const evidence = await withSession(container, db, false, `${stage}: storage`, async owner => {
    const sample = parseSample(await owner(sampleSql, 'sample before search'));
    const samplePath = `${dir}/postgres-samples.json`;
    save(samplePath, {before: sample});
    const sampleAfter = async () => {
      let after;
      try { after = parseSample(await owner(sampleSql, 'sample after search')); }
      catch { /* The diagnostic sample must preserve the snapshot's original outcome. */ }
      save(samplePath, {before: sample, after});
    };
    let storage;
    try {
      storage = physical(await owner(physicalSql, 'inspect storage'));
      save(`${dir}/storage.json`, {id, sample, physical: storage});
    } catch (error) {
      await sampleAfter();
      throw error;
    }
    if (diagnostics) {
      try {
        diagnostics.storage = await termStorage(container, stage, sample, storage.visibility,
          id === 'W0' ? storage.visibility.heap_pages : w0Blocks);
      } catch { diagnostics.storage = {status: 'error'}; }
    }
    const {page} = productionPath();
    const measure = async () => {
      try { return await search(container, dir, stage, smoke, page); }
      finally { await sampleAfter(); }
    };
    // Run diagnostics after scored statements so the extra scans cannot warm their cache.
    const measurements = diagnostics ? await withWarmupPlans(measure,
      (raw, query) => warmupPlan(container, stage, page, raw, query), diagnostics.warmupPlans) : await measure();
    return {id, sample, physical: storage, search: measurements};
  });
  save(`${dir}/snapshot.json`, evidence);
  return evidence;
}
export type Snapshot = Awaited<ReturnType<typeof capture>>;
