import { parseWalDump } from '../../log-compare/diagnostics.ts';
import { boundedCommand } from '../../search-engines/bench.ts';
import type { Stack } from '../../slice5/stack.ts';

const terms = 'public.message_search_terms';
export const maintenance = terms + '_maintenance';
const messages = 'public.messages';
const channelLog = 'public.channel_log';
const relationsSQL = `WITH heaps AS (
  SELECT oid, reltoastrelid, 'public.' || relname AS name FROM pg_class
  WHERE oid IN ('${terms}'::regclass, '${messages}'::regclass, '${channelLog}'::regclass)
), targets AS (
  SELECT oid, name FROM heaps
  UNION ALL
  SELECT i.indexrelid, 'public.' || c.relname FROM heaps h
    JOIN pg_index i ON i.indrelid = h.oid JOIN pg_class c ON c.oid = i.indexrelid
  UNION ALL
  SELECT reltoastrelid, name || '.toast' FROM heaps WHERE reltoastrelid <> 0
  UNION ALL
  SELECT i.indexrelid, h.name || '.toast.' || c.relname FROM heaps h
    JOIN pg_index i ON i.indrelid = h.reltoastrelid JOIN pg_class c ON c.oid = i.indexrelid
)
SELECT json_agg(json_build_object('name', t.name, 'oid', t.oid::bigint,
  'locator', concat_ws('/', coalesce(nullif(c.reltablespace, 0), d.dattablespace),
    d.oid, pg_relation_filenode(t.oid))) ORDER BY t.name)
FROM targets t JOIN pg_class c ON c.oid = t.oid
CROSS JOIN pg_database d WHERE d.datname = current_database();`;

export type Relation = { name: string; oid: number; locator: string };
type WalRange = { start: string; end: string };

export function resolveRelations(sql: Stack['sql'], withoutMaintenance: boolean): Relation[] {
  const rows: Relation[] = JSON.parse(sql(relationsSQL));
  if (!Array.isArray(rows) || rows.some(({ locator, oid }) => !/^[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/.test(locator) ||
      !Number.isSafeInteger(oid) || oid <= 0)) throw new Error('INVALID WAL relation locators');
  const names = new Set(rows.map(row => row.name));
  if (names.size !== rows.length || ![terms, terms + '_lookup', terms + '.toast', messages, channelLog].every(name => names.has(name)) ||
      names.has(maintenance) === withoutMaintenance || !rows.some(row => row.name.startsWith(messages + '_')))
    throw new Error('INVALID WAL relation inventory for R arm');
  return rows;
}

export function verifyRelations(before: Relation[], after: Relation[]) {
  const end = new Map(after.map(row => [row.name, row]));
  const changed = before.find(row => end.get(row.name)?.locator !== row.locator || end.get(row.name)?.oid !== row.oid);
  if (changed || before.length !== after.length)
    throw new Error(`INVALID WAL relation inventory changed${changed ? ` (relfilenode or OID for ${changed.name})` : ''}`);
}

export function parseRelationWal(raw: string) {
  // PostgreSQL 18.6 exits successfully with empty stdout when no record matches the filter.
  return raw.trim() ? parseWalDump(raw) : {
    byRecord: {}, byResourceManager: {}, total: { records: 0, recordBytes: 0, fpiBytes: 0, bytes: 0 },
  };
}

export function normalizeWal({ bytes, records }: { bytes: number; records: number }, commits: number, termRows: number) {
  if (![bytes, records, commits, termRows].every(Number.isSafeInteger) || bytes < 0 || records < 0 || commits <= 0 || termRows <= 0)
    throw new Error('INVALID WAL counts or denominators');
  return { bytes, records, perVerifiedCommit: { bytes: bytes / commits, records: records / commits },
    perTermRow: { bytes: bytes / termRows, records: records / termRows } };
}

export function relationWal(stack: Pick<Stack, 'dc' | 'sql' | 'db'>, range: WalRange, relations: Relation[],
  verifiedCommits: number, termRows: number) {
  if (![range.start, range.end].every(lsn => /^[\dA-F]+\/[\dA-F]+$/i.test(lsn)) || range.start === range.end)
    throw new Error('INVALID WAL LSN range');
  const bindir = stack.dc('exec', '-T', 'db', 'pg_config', '--bindir');
  const dataDir = stack.sql('SHOW data_directory');
  const timeline = stack.sql('SELECT timeline_id FROM pg_control_checkpoint()');
  const rows = relations.map(relation => {
    let raw: string;
    try {
      raw = boundedCommand('docker', ['exec', '-u', 'postgres', '-e', 'LC_ALL=C', stack.db, bindir + '/pg_waldump',
        '--stats=record', '--path', dataDir + '/pg_wal', '--timeline', timeline, '--start', range.start, '--end', range.end,
        '--relation', relation.locator], 120_000);
    } catch {
      throw new Error(`INVALID pg_waldump failed for ${relation.name} over ${range.start}–${range.end}`);
    }
    const total = parseRelationWal(raw).total;
    if ([terms, terms + '_lookup', maintenance, messages].includes(relation.name) && !total.records)
      throw new Error(`INVALID pg_waldump returned no Send WAL for ${relation.name}`);
    return { ...relation, ...normalizeWal(total, verifiedCommits, termRows), raw };
  });
  return { ...range, timeline: Number(timeline), verifiedCommits, termRows, relations: rows,
    scope: 'Whole WAL records matching relation blocks. Filters may overlap. LSN bytes include WAL overhead and unlisted records.' };
}
