import assert from 'node:assert/strict';
import { resolveRelations, parseRelationWal, relationWal, verifyRelations, walStartCheckpoint } from '../diag-621/wal/relation-wal.ts';
import { boundedCommand } from '../search-engines/bench.ts';
import { docker } from '../slice5/stack.ts';

export function walInventory(db: string, sql: (query: string) => string) {
  const withoutMaintenance = sql("SELECT to_regclass('public.message_search_terms_maintenance') IS NULL") === 't';
  const relations = resolveRelations(sql, withoutMaintenance);
  const bin = docker('exec', db, 'pg_config', '--bindir') + '/pg_waldump';
  const path = sql('SHOW data_directory') + '/pg_wal';
  const prefix = ['exec', '-u', 'postgres', '-e', 'LC_ALL=C', db, bin];
  const range = (start: string, end: string, timeline: number) =>
    ['--path', path, '--timeline', String(timeline), '--start', start, '--end', end];
  return {
    start(lsn: string) { return walStartCheckpoint(sql, lsn); },
    window(start: string, end: string, checkpoint: ReturnType<typeof walStartCheckpoint>, messages: number, terms: number) {
      verifyRelations(relations, resolveRelations(sql, withoutMaintenance));
      return relationWal({db, sql, dc: () => docker('exec', db, 'pg_config', '--bindir')},
        {start, end}, checkpoint, relations, messages, terms);
    },
    closing(start: string, end: string, timeline: number) {
      verifyRelations(relations, resolveRelations(sql, withoutMaintenance));
      assert.ok([start, end].every(lsn => /^[A-F\d]+\/[A-F\d]+$/i.test(lsn)), 'invalid closing WAL range');
      return relations.map(relation => {
        // A manual VACUUM can legitimately emit no WAL for a Send relation.
        const raw = start === end ? '' : boundedCommand('docker', [...prefix, '--stats=record', ...range(start, end, timeline),
          '--relation', relation.locator], 120_000);
        return {...relation, ...parseRelationWal(raw).total};
      });
    },
  };
}

export async function withRetainedWal<T>(stack: {retainWal: () => void; releaseWal: () => void}, run: () => Promise<T>) {
  stack.retainWal();
  try { return await run(); }
  finally { stack.releaseWal(); }
}
