import { sampleLimitMs } from './cells.ts';
import { timestamp, type Fixture } from './fixture.ts';
import type { Backlog, Sample, Values } from './judge.ts';
import type { SqlSession } from './sql.ts';

export async function sample(sql: Pick<SqlSession, 'query'>, f: Fixture, atUs: number, cutoffUs: number): Promise<Sample | null> {
  const start = performance.now();
  const eventToQueryMs = (Date.now() * 1000 - atUs) / 1000;
  const result = await sql.query(`
    SELECT replace(o.id::text, '-', ''), raw_rows, aligned_rows,
      coalesce((extract(epoch FROM (${timestamp(atUs)} - raw_oldest - interval '168 hours')) * 1000000)::bigint, 0),
      coalesce((extract(epoch FROM (${timestamp(atUs)} - aligned_oldest - interval '168 hours')) * 1000000)::bigint, 0)
    FROM unnest(ARRAY[${f.activeSql}]) AS o(id)
    CROSS JOIN LATERAL (
      SELECT count(*) AS raw_rows, min(created_at) AS raw_oldest,
        count(*) FILTER (WHERE created_at <= ${timestamp(cutoffUs)} - interval '168 hours') AS aligned_rows,
        min(created_at) FILTER (WHERE created_at <= ${timestamp(cutoffUs)} - interval '168 hours') AS aligned_oldest
      FROM operation_receipts
      WHERE organization_id = o.id AND created_at <= ${timestamp(atUs)} - interval '168 hours'
    ) AS b;`, true);
  const elapsedMs = performance.now() - start;
  if (result === null || elapsedMs >= sampleLimitMs) return null;
  const empty = (): Backlog => ({ rows: 0, oldestUs: 0 });
  const values = (): Values => ({
    organizations: Object.fromEntries(f.organizations.map(id => [id, empty()])), total: empty(),
  });
  const raw = values(), aligned = values();
  const lines = result.split('\n');
  if (lines.length !== f.active.length) throw new Error('Unexpected Organization count in sample');
  const active = new Set(f.active);
  for (const line of lines) {
    const [id, rawRows, alignedRows, rawAge, alignedAge] = line.split('|');
    if (!active.delete(id)) throw new Error('Unexpected Organization in sample');
    for (const [target, rowCount, age] of [[raw, rawRows, rawAge], [aligned, alignedRows, alignedAge]] as const) {
      const rows = Number(rowCount), oldestUs = Number(age);
      if (![rows, oldestUs].every(n => Number.isSafeInteger(n) && n >= 0)) throw new Error('Invalid backlog in sample');
      target.organizations[id] = { rows, oldestUs };
      target.total.rows += rows;
      target.total.oldestUs = Math.max(target.total.oldestUs, oldestUs);
    }
  }
  return { raw, aligned, elapsedMs, eventToQueryMs, cutoffUs };
}
