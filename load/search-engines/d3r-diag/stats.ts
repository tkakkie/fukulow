import assert from 'node:assert/strict';
import { relationScanBuffers, type Explain } from './explain.ts';
import { ownerSql, type Fixture } from './fixture.ts';
import type { Query } from './psql.ts';

type Blocks = {read: number; hit: number};
export type Stats = Record<'termHeap' | 'termIndex' | 'messageHeap' | 'messageIndexes', Blocks> & {sharedRead: number};
const names = ['termHeap', 'termIndex', 'messageHeap', 'messageIndexes'] as const;
const snapshot = `SELECT json_build_object(
  'termHeap', (SELECT json_build_object('read', heap_blks_read, 'hit', heap_blks_hit)
    FROM pg_statio_user_tables WHERE relid = 'public.message_search_terms'::regclass),
  'termIndex', (SELECT json_build_object('read', idx_blks_read, 'hit', idx_blks_hit)
    FROM pg_statio_user_indexes WHERE indexrelid = 'public.message_search_terms_lookup'::regclass),
  'messageHeap', (SELECT json_build_object('read', heap_blks_read, 'hit', heap_blks_hit)
    FROM pg_statio_user_tables WHERE relid = 'public.messages'::regclass),
  'messageIndexes', (SELECT json_build_object('read', idx_blks_read, 'hit', idx_blks_hit)
    FROM pg_statio_user_tables WHERE relid = 'public.messages'::regclass),
  'sharedRead', (SELECT coalesce(sum(read_bytes), 0) / current_setting('block_size')::bigint
    FROM pg_stat_get_backend_io(pg_backend_pid()) WHERE object = 'relation'));`;

export async function statSnapshot(query: Query): Promise<Stats> {
  return JSON.parse(await query(`SELECT pg_stat_force_next_flush() AS flushed \\gset
    SELECT pg_stat_clear_snapshot() AS cleared \\gset
    ${snapshot}`));
}

export function delta(before: Stats, after: Stats): Stats {
  const change = {...after, sharedRead: after.sharedRead - before.sharedRead};
  assert.ok(Number.isSafeInteger(change.sharedRead) && change.sharedRead >= 0, 'Backend block statistics reset');
  for (const name of names) {
    const read = after[name].read - before[name].read;
    const hit = after[name].hit - before[name].hit;
    assert.ok([read, hit].every(value => Number.isSafeInteger(value) && value >= 0), `Statistics reset: ${name}`);
    change[name] = {read, hit};
  }
  return change;
}

export function knownDelta(observed: Stats, plan: {sharedReads: number; nodes: {hits: number}[]}) {
  const {termHeap, termIndex, messageHeap, messageIndexes} = observed;
  return termHeap.read + termIndex.read === plan.sharedReads &&
    termHeap.hit + termIndex.hit === plan.nodes[0]?.hits &&
    termIndex.read + termIndex.hit > 0 &&
    messageHeap.read + messageHeap.hit + messageIndexes.read + messageIndexes.hit === 0;
}

export function knownColdDelta(stats: Stats, explain?: Explain) {
  const {termHeap, termIndex, messageHeap, messageIndexes} = stats;
  const terms = {read: termHeap.read + termIndex.read, hit: termHeap.hit + termIndex.hit};
  const scan = explain?.Plan ? relationScanBuffers(explain.Plan, 'message_search_terms') : null;
  const planning = explain?.Planning && {
    read: explain.Planning['Shared Read Blocks'] ?? null, hit: explain.Planning['Shared Hit Blocks'] ?? null,
  };
  // The scan excludes cold catalog accesses elsewhere in the plan. Planning can still touch the term index.
  const ok = !!scan && !!planning && (['read', 'hit'] as const).every(kind => {
    const allowance = planning[kind];
    return allowance !== null && Number.isSafeInteger(allowance) &&
      terms[kind] >= scan[kind] && terms[kind] - scan[kind] <= allowance;
  }) && termIndex.read + termIndex.hit > 0 &&
    messageHeap.read + messageHeap.hit + messageIndexes.read + messageIndexes.hit === 0;
  return {ok, details: {stats, terms, scan, planning: planning ?? null}};
}

export type Visibility = {pages: number; allVisible: number; vacuum: number; autovacuum: number; statsReset: string | null};
export function visibility(fixture: Fixture, relation: 'messages' | 'message_search_terms' = 'message_search_terms'): Visibility {
  return JSON.parse(ownerSql(fixture, `SELECT json_build_object(
    'pages', pg_relation_size(relid) / current_setting('block_size')::bigint,
    'allVisible', (SELECT all_visible FROM public.pg_visibility_map_summary(relid)),
    'vacuum', vacuum_count, 'autovacuum', autovacuum_count,
    'statsReset', (SELECT stats_reset FROM pg_stat_database WHERE datname = current_database()))
    FROM pg_stat_user_tables WHERE relid = 'public.${relation}'::regclass;`));
}
