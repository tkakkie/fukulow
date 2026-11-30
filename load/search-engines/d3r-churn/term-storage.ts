import assert from 'node:assert/strict';
import { db } from './design.ts';
import { count, heap, type Sample } from './sampler.ts';
import { withSession } from './session.ts';

type Coverage = {all_visible: number; all_frozen: number; heap_pages: number};

export function visibilityCoverage(value: Coverage) {
  const {all_visible, all_frozen, heap_pages} = value;
  assert.ok([all_visible, all_frozen, heap_pages].every(count) &&
    all_frozen <= all_visible && all_visible <= heap_pages, 'Invalid visibility coverage');
  return {all_visible, all_frozen, heap_pages,
    allVisibleShare: heap_pages ? all_visible / heap_pages : null,
    allFrozenShare: heap_pages ? all_frozen / heap_pages : null};
}

export function tailSql(start: number, end: number) {
  assert.ok(count(start) && count(end) && end >= start, 'Invalid visibility block range');
  return `SELECT jsonb_build_object(
    'all_visible', count(*) FILTER (WHERE all_visible),
    'all_frozen', count(*) FILTER (WHERE all_frozen),
    'heap_pages', ${end - start})
  FROM pg_visibility_map('${heap}') WHERE blkno >= ${start} AND blkno < ${end};`;
}

export async function termStorage(container: string, stage: string, sample: Sample, whole: Coverage, w0Blocks?: number) {
  const {n_live_tup, n_dead_tup, n_ins_since_vacuum, n_mod_since_analyze,
    last_vacuum, last_autovacuum, last_analyze, last_autoanalyze,
    vacuum_count, autovacuum_count, analyze_count, autoanalyze_count} = sample.terms;
  const endBlock = whole.heap_pages;
  let tail: ({startBlock: number; endBlock: number} & ReturnType<typeof visibilityCoverage>) |
    {status: 'error'} = {status: 'error'};
  if (w0Blocks !== undefined) {
    try {
      const raw = w0Blocks === endBlock ? {all_visible: 0, all_frozen: 0, heap_pages: 0} :
        JSON.parse(await withSession(container, db, false, `${stage}: term visibility`, sql => sql(tailSql(w0Blocks, endBlock))));
      tail = {startBlock: w0Blocks, endBlock, ...visibilityCoverage(raw)};
    } catch { /* Keep the whole-heap evidence if the tail diagnostic fails. */ }
  }
  return {at: sample.at, bytes: sample.bytes, stats: {n_live_tup, n_dead_tup, n_ins_since_vacuum, n_mod_since_analyze,
    last_vacuum, last_autovacuum, last_analyze, last_autoanalyze, vacuum_count, autovacuum_count, analyze_count, autoanalyze_count},
    whole: visibilityCoverage(whole), tail};
}
