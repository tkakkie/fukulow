import assert from 'node:assert/strict';
import type { Fixture } from '../../diag-621/wal/wal-fixture.ts';
import { literal, member, org } from '../seed.ts';
import { forcedTailBytes, primary, walCells } from './config.ts';
import { inlineFilters, ownerScope, scopedPredicate, seal } from './fixture.ts';
import { walBodySql } from './wal-body.ts';

export type WalCell = typeof walCells[number];
export type Wal = {
  id: WalCell['id']; sends: number; messageWal: number; normalWal: number; forcedWal: number; drainWal: number;
  relationBytes: number; filterBytes: number; maxFilterBytes: number; maxBodyBytes: number; cappedBlocks: number;
  normalBlocks: number; forcedFull: number; drainedPartial: number; lagging: number; pendingAfterNormal: number; lowTraffic: number;
  sealedMessages: number; pending: number; inline: boolean; searchWalPerSend: number;
  searchBytesPerSend: number; messageWalPerSend: number;
};
const organization = org(1);

export function traffic(cell: WalCell, smoke: boolean) {
  return Array.from({ length: cell.channels }, (_, channel) => ({
    id: `621b0000-0000-4000-a000-${(10_000 * (walCells.indexOf(cell) + 1) + channel).toString(16).padStart(12, '0')}`,
    sends: smoke ? (channel === 0 ? cell.body === 'short' ? 2_201 : 4 : 1)
      : channel === 0 ? 2_301 : channel === 1 ? 1_100 : 5,
  }));
}

export async function measureWal(fixture: Fixture, cell: WalCell, smoke: boolean, checkActive: () => void): Promise<Wal> {
  const workload = traffic(cell, smoke);
  const sends = workload.reduce((sum, channel) => sum + channel.sends, 0);
  const values = workload.map(c => `(${literal(c.id)}::uuid, ${c.sends})`).join(', ');
  const bodyBytes = cell.body === 'short' ? 17 : 16_000;
  const predicate = scopedPredicate(organization, workload.map(c => c.id));

  const anchor = async () => {
    checkActive();
    const raw = await fixture.psql(`SELECT pg_current_wal_insert_lsn()
      WHERE NOT EXISTS (SELECT 1 FROM pg_stat_activity WHERE backend_type = 'client backend'
        AND pid <> pg_backend_pid());`);
    assert.match(raw, /^[0-9A-F]+\/[0-9A-F]+$/i, 'Missing WAL anchor or another PostgreSQL client');
    return raw;
  };
  const walBetween = async (start: string, end: string) =>
    Number(await fixture.psql(`SELECT pg_wal_lsn_diff(${literal(end)}, ${literal(start)});`));
  const space = async () => Number(await fixture.psql(`SELECT pg_total_relation_size('block_filter.blocks')
    + pg_total_relation_size('block_filter.coverage');`));
  const pending = async () => JSON.parse(await fixture.psql(`SELECT coalesce(json_agg(row_to_json(q)), '[]') FROM (
    SELECT channel_id AS id, count(*) AS messages, sum(octet_length(body)) AS bytes FROM public.messages m
    LEFT JOIN block_filter.coverage c USING (organization_id, channel_id)
    WHERE ${predicate} AND m.seq > coalesce(c.hi_seq, 0)
    GROUP BY channel_id ORDER BY channel_id
  ) q;`)) as { id: string; messages: number; bytes: number }[];
  const counts = (raw: string) => raw.split('\n').filter(line => /^\d+\|\d+$/.test(line)).map(line => line.split('|').map(Number));

  await fixture.psql('TRUNCATE block_filter.blocks, block_filter.coverage;',
    `INSERT INTO public.channels (organization_id, id, name, visibility)
      SELECT ${literal(organization)}, id, 'block-filter WAL ' || id, 'public'
      FROM (VALUES ${values}) v(id, sends);`, 'CHECKPOINT;');
  const initialBytes = await space();
  const start = await anchor();
  // This transaction isolates bulk Message/index WAL from Search WAL.
  // It omits the rest of the application Send path.
  await fixture.psql(`SET session_replication_role = replica;
    INSERT INTO public.messages (organization_id, id, channel_id, seq, sender, client_message_id,
      body, created_at, version, send_digest)
    SELECT ${literal(organization)}, md5(v.id::text || i)::uuid, v.id, i,
      ${literal(member(1, 1))}, md5('client/' || v.id::text || i)::uuid,
      ${walBodySql(cell.body)}, '2026-12-02 00:00:00+00'::timestamptz + i * interval '20 milliseconds',
      i, sha256(i::text::bytea)
    FROM (VALUES ${values}) v(id, sends) CROSS JOIN LATERAL generate_series(1, v.sends) i;`);
  const afterSend = await anchor();

  // Skip the busiest Channel in the background tick. Force progress only for
  // tails above the text cap, then charge a separate drain of every residue.
  const runSeals = async (channels: { id: string }[], drain: boolean) => {
    if (!channels.length) return [];
    const result = counts(await fixture.psql(ownerScope(organization), ...channels.map(c => seal(organization, c.id, drain))));
    assert.equal(result.length, channels.length);
    return result;
  };
  const sumAt = (rows: number[][], i: number) => rows.reduce((sum, row) => sum + row[i], 0);
  const normal = await runSeals(workload.slice(1), false);
  const afterNormal = await anchor();
  const pendingRows = await pending();
  const backlog = pendingRows.filter(c => c.bytes >= forcedTailBytes);
  assert.deepEqual(backlog.map(c => c.id), [workload[0].id], 'Expected a delayed worker on the busiest Channel');
  const forced = await runSeals(backlog, false);
  const afterForced = await anchor();
  const residue = await pending();
  assert.ok(residue.every(c => c.bytes < forcedTailBytes));
  const drained = await runSeals(residue, true);
  assert.equal(sumAt(drained, 0), 0, 'Drain found a block the normal or forced worker should have sealed');
  const afterDrain = await anchor();

  const [inserted, wrongLength, distinctBodies] = JSON.parse(await fixture.psql(`SELECT json_build_array(count(*),
    count(*) FILTER (WHERE octet_length(body) <> ${bodyBytes}), count(DISTINCT md5(body)))
    FROM public.messages WHERE ${predicate};`));
  assert.equal(inserted, sends);
  assert.equal(wrongLength, 0, 'WAL body length changed');
  assert.ok(distinctBodies > sends / 2, 'WAL bodies lack variety');

  const stored = JSON.parse(await fixture.psql(`SELECT json_build_object(
    'sealedMessages', coalesce(sum(messages), 0), 'filterBytes', coalesce(sum(octet_length(bits)), 0),
    'maxFilterBytes', max(octet_length(bits)), 'maxBodyBytes', max(body_bytes),
    'minDistinctTerms', min(distinct_terms), 'maxDistinctTerms', max(distinct_terms),
    'cappedBlocks', count(*) FILTER (WHERE distinct_terms * ${primary.bitsPerTerm} > octet_length(bits) * 8),
    'inline', ${inlineFilters}) FROM block_filter.blocks b WHERE ${predicate};`));
  assert.equal(stored.sealedMessages, sends);
  assert.deepEqual(await pending(), []);

  const messageWal = await walBetween(start, afterSend);
  const normalWal = await walBetween(afterSend, afterNormal);
  const forcedWal = await walBetween(afterNormal, afterForced);
  const drainWal = await walBetween(afterForced, afterDrain);
  const relationBytes = await space() - initialBytes;
  return { id: cell.id, sends, ...stored, bodyBytes, distinctBodies, relationBytes, messageWal, normalWal, forcedWal, drainWal,
    lagging: backlog.reduce((sum, row) => sum + row.messages, 0),
    pendingAfterNormal: pendingRows.reduce((sum, row) => sum + row.messages, 0),
    normalBlocks: sumAt(normal, 0), forcedFull: sumAt(forced, 0), drainedPartial: sumAt(drained, 1),
    lowTraffic: workload.filter(c => c.sends * bodyBytes < primary.blockBytes).length,
    pending: 0, searchWalPerSend: (normalWal + forcedWal + drainWal) / sends,
    searchBytesPerSend: relationBytes / sends, messageWalPerSend: messageWal / sends };
}
