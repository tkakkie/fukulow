import assert from 'node:assert/strict';
import { resolveRelations, parseRelationWal, relationWal, verifyRelations, walStartCheckpoint } from '../diag-621/wal/relation-wal.ts';
import { boundedCommand } from '../search-engines/bench.ts';
import { docker } from '../slice5/stack.ts';
import { fullPageImages } from './fpi.ts';

export function walInventory(db: string, sql: (query: string) => string, signal: AbortSignal) {
  const withoutMaintenance = sql("SELECT to_regclass('public.message_search_terms_maintenance') IS NULL") === 't';
  const relations = resolveRelations(sql, withoutMaintenance);
  const bin = docker('exec', db, 'pg_config', '--bindir') + '/pg_waldump';
  const path = sql('SHOW data_directory') + '/pg_wal';
  const prefix = ['exec', '-u', 'postgres', '-e', 'LC_ALL=C', db, bin];
  const range = (start: string, end: string, timeline: number) =>
    ['--path', path, '--timeline', String(timeline), '--start', start, '--end', end];
  return {
    start(lsn: string) { return walStartCheckpoint(sql, lsn); },
    async window(start: string, end: string, checkpoint: ReturnType<typeof walStartCheckpoint>, messages: number, terms: number) {
      verifyRelations(relations, resolveRelations(sql, withoutMaintenance));
      const report = relationWal({db, sql, dc: () => docker('exec', db, 'pg_config', '--bindir')},
        {start, end}, checkpoint, relations, messages, terms);
      const images = await fullPageImages(prefix, range(start, end, checkpoint.timeline), signal);
      return {...report, relations: report.relations.map(row => ({...row, fpi: images.get(row.locator) ?? 0}))};
    },
    async closing(start: string, end: string, timeline: number) {
      verifyRelations(relations, resolveRelations(sql, withoutMaintenance));
      assert.ok([start, end].every(lsn => /^[A-F\d]+\/[A-F\d]+$/i.test(lsn)), 'invalid closing WAL range');
      const images = start === end ? new Map<string, number>() : await fullPageImages(prefix, range(start, end, timeline), signal);
      return relations.map(relation => {
        // A manual VACUUM can legitimately emit no WAL for a Send relation.
        const raw = start === end ? '' : boundedCommand('docker', [...prefix, '--stats=record', ...range(start, end, timeline),
          '--relation', relation.locator], 120_000);
        return {...relation, ...parseRelationWal(raw).total, fpi: images.get(relation.locator) ?? 0};
      });
    },
  };
}
