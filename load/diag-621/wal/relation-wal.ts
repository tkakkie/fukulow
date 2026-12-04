import { parseWalDump } from '../../log-compare/diagnostics.ts';
import { boundedCommand } from '../../search-engines/bench.ts';
import type { Stack } from '../../slice5/stack.ts';

const terms = 'public.message_search_terms';
export const maintenance = terms + '_maintenance';
const messages = 'public.messages';
const channelLog = 'public.channel_log';
const requiredHeaps = [terms, messages, channelLog, 'public.channels', 'public.users'];
const relationsSQL = `WITH heaps AS (
  SELECT c.oid, c.reltoastrelid, n.nspname || '.' || c.relname AS name
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
  WHERE c.oid IN (${requiredHeaps.map(name => `'${name}'::regclass`).join(', ')})
     OR c.oid IN (SELECT confrelid FROM pg_constraint WHERE contype = 'f'
       AND conrelid IN ('${terms}'::regclass, '${messages}'::regclass))
), targets AS (
  SELECT oid, name FROM heaps
  UNION ALL
  SELECT i.indexrelid, n.nspname || '.' || c.relname FROM heaps h
    JOIN pg_index i ON i.indrelid = h.oid JOIN pg_class c ON c.oid = i.indexrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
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
const lsnPattern = /^[\dA-F]+\/[\dA-F]+$/i;

export function walStartCheckpoint(sql: Stack['sql'], start: string) {
  if (!lsnPattern.test(start)) throw new Error('INVALID WAL start LSN');
  const checkpoint: { redoLsn: string; bytesSinceRedo: number; timeline: number } = JSON.parse(sql(`
    SELECT json_build_object('redoLsn', redo_lsn, 'bytesSinceRedo', pg_wal_lsn_diff('${start}', redo_lsn),
      'timeline', timeline_id) FROM pg_control_checkpoint();`));
  if (!lsnPattern.test(checkpoint.redoLsn) || !Number.isSafeInteger(checkpoint.bytesSinceRedo) ||
      checkpoint.bytesSinceRedo < 0 || !Number.isSafeInteger(checkpoint.timeline) || checkpoint.timeline <= 0)
    throw new Error('INVALID WAL checkpoint at window start');
  return checkpoint;
}

export function resolveRelations(sql: Stack['sql'], withoutMaintenance: boolean): Relation[] {
  const rows: Relation[] = JSON.parse(sql(relationsSQL));
  if (!Array.isArray(rows) || rows.some(({ locator, oid }) => !/^[1-9]\d*\/[1-9]\d*\/[1-9]\d*$/.test(locator) ||
      !Number.isSafeInteger(oid) || oid <= 0)) throw new Error('INVALID WAL relation locators');
  const names = new Set(rows.map(row => row.name));
  if (names.size !== rows.length || ![...requiredHeaps, terms + '_lookup', terms + '.toast'].every(name => names.has(name)) ||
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

type WalCounts = ReturnType<typeof parseRelationWal>['total'];
const countKeys = ['records', 'recordBytes', 'fpiBytes', 'bytes'] as const;

export function normalizeWal(total: WalCounts, commits: number, termRows: number) {
  if (countKeys.some(key => !Number.isSafeInteger(total[key]) || total[key] < 0) ||
      total.recordBytes + total.fpiBytes !== total.bytes ||
      ![commits, termRows].every(n => Number.isSafeInteger(n) && n > 0))
    throw new Error('INVALID WAL counts or denominators');
  const per = (n: number) => ({ records: total.records / n, recordBytes: total.recordBytes / n,
    fpiBytes: total.fpiBytes / n, bytes: total.bytes / n });
  return { ...total, perVerifiedCommit: per(commits), perTermRow: per(termRows) };
}

function attributionBounds(total: WalCounts, rows: WalCounts[]) {
  return Object.fromEntries(countKeys.map(key => {
    const min = Math.max(0, ...rows.map(row => row[key]));
    if (min > total[key]) throw new Error('INVALID relation WAL exceeds whole-window WAL');
    const max = Math.min(total[key], rows.reduce((sum, row) => sum + row[key], 0));
    return [key, { attributed: { min, max }, unattributed: { min: total[key] - max, max: total[key] - min } }];
  }));
}

export function relationWal(stack: Pick<Stack, 'dc' | 'sql' | 'db'>,
  range: { start: string; end: string }, checkpoint: ReturnType<typeof walStartCheckpoint>, relations: Relation[],
  verifiedCommits: number, termRows: number) {
  if (![range.start, range.end].every(lsn => lsnPattern.test(lsn)) || range.start === range.end)
    throw new Error('INVALID WAL LSN range');
  const bindir = stack.dc('exec', '-T', 'db', 'pg_config', '--bindir');
  const dataDir = stack.sql('SHOW data_directory');
  const prefix = ['exec', '-u', 'postgres', '-e', 'LC_ALL=C', stack.db, bindir + '/pg_waldump'];
  const pgWaldumpVersion = boundedCommand('docker', [...prefix, '--version'], 120_000);
  if (!pgWaldumpVersion.startsWith('pg_waldump (PostgreSQL) ')) throw new Error('INVALID pg_waldump version');
  const capture = (relation?: Relation) => {
    let raw: string;
    try {
      raw = boundedCommand('docker', [...prefix, '--stats=record', '--path', dataDir + '/pg_wal',
        '--timeline', String(checkpoint.timeline), '--start', range.start, '--end', range.end,
        ...(relation ? ['--relation', relation.locator] : [])], 120_000);
    } catch {
      throw new Error(`INVALID pg_waldump failed for ${relation?.name ?? 'the whole window'} over ${range.start}–${range.end}`);
    }
    const total = parseRelationWal(raw).total;
    if ((!relation || [terms, terms + '_lookup', maintenance, messages].includes(relation.name)) && !total.records)
      throw new Error(`INVALID pg_waldump returned no Send WAL for ${relation?.name ?? 'the whole window'}`);
    return { ...normalizeWal(total, verifiedCommits, termRows), raw };
  };
  const wholeWindow = capture();
  const rows = relations.map(relation => ({ ...relation, ...capture(relation) }));
  return { ...range, timeline: checkpoint.timeline, checkpointAtStart: checkpoint, pgWaldumpVersion,
    verifiedCommits, termRows, wholeWindow, relations: rows, attributionBounds: attributionBounds(wholeWindow, rows),
    scope: 'Whole WAL records matching relation blocks. Filters may overlap. Messages WAL includes foreign-key locks. LSN bytes include WAL overhead.' };
}
