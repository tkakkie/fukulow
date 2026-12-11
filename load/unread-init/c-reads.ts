import type { Database, Session } from './database.ts';
import { authorIndex, frontier, memberId, type CPoint } from './c-fixture.ts';
import { stopOnPlanFailure, type RecordFailure } from './c-fail-fast.ts';
import { cPlanFlags } from './c-plans.ts';
import { documents, type Plan } from './plans.ts';
import { modes } from './reads.ts';
import { argsQuery, begin, channel, member, org, postGrant, readSetup, sparse } from './sql.ts';
import { captureTopicPositions, snapshotTopicPositions } from './topic-positions.ts';

export type CReadSql = Parameters<typeof readSetup>[0] & { newer: string };
export interface ReadTrialCell {
  cell: string;
  sampleMs: number[];
  plans: Plan[][];
  flags: ReturnType<typeof cPlanFlags>;
}

export const normalizedParents = `SELECT coalesce(jsonb_agg(to_jsonb(p)-'snapshot_id'-'snapshot_has_own'
  ORDER BY channel_id,member_id),'[]') FROM channel_read_positions p WHERE organization_id=${org};`;

export const normalizedTopics = `
SELECT channel_id,member_id,topic_id,read_seq,read_ordinal,read_own_ordinal
FROM topic_read_positions WHERE organization_id=${org}
UNION ALL
SELECT r.channel_id,r.member_id,t.topic_id,r.initial_seq,t.total_ordinal,COALESCE(o.own_ordinal,0)
FROM channel_read_positions r JOIN unread_snapshot_totals t
    ON (t.organization_id,t.channel_id,t.frontier,t.snapshot_id)=(r.organization_id,r.channel_id,r.initial_seq,r.snapshot_id)
LEFT JOIN unread_snapshot_own o ON r.snapshot_has_own
    AND (o.organization_id,o.channel_id,o.frontier,o.snapshot_id,o.topic_id,o.member_id)
        =(t.organization_id,t.channel_id,t.frontier,t.snapshot_id,t.topic_id,r.member_id)
WHERE r.organization_id=${org} AND NOT EXISTS (
    SELECT FROM topic_read_positions p WHERE (p.organization_id,p.channel_id,p.member_id,p.topic_id)
      =(r.organization_id,r.channel_id,r.member_id,t.topic_id))`;

export type ReadQuery = 'counts' | 'projection' | 'newer';
interface ReadCase {
  name: string;
  query: ReadQuery;
  memberIndex: number;
  window: 'current' | 'old';
}
const primaryCases: ReadCase[] = [
  { name: 'counts', query: 'counts', memberIndex: 1, window: 'current' },
  { name: 'projection', query: 'projection', memberIndex: 1, window: 'current' },
];

export function readCases(point: CPoint) {
  const author = authorIndex(point);
  const extra: ReadCase[] = point.stratum === 'original' ? [] : [
    { name: 'returning/old-W/older', query: 'projection', memberIndex: author, window: 'old' },
    { name: 'returning/old-W/newer', query: 'newer', memberIndex: author, window: 'old' },
  ];
  if (point.stratum === 'mixed') extra.push(
    { name: 'returning/counts', query: 'counts', memberIndex: author, window: 'current' },
    { name: 'returning/projection', query: 'projection', memberIndex: author, window: 'current' },
    { name: 'legacy/counts', query: 'counts', memberIndex: point.members + 1, window: 'current' },
    { name: 'legacy/projection', query: 'projection', memberIndex: point.members + 1, window: 'current' },
  );
  return [...primaryCases, ...extra.map(entry => point.stratum === 'near-all-marked'
    ? { ...entry, name: entry.name.replace('returning/', '') } : entry)];
}
export const readStages = (point: CPoint) => point.stratum === 'near-all-marked' ? ['baseline', 'sparse', 'near-all'] : ['baseline', 'sparse'];
export const cReadCells = (point: CPoint) => readStages(point).flatMap(stage => readCases(point)
  .flatMap(query => modes.map(mode => `${stage}/${query.name}/${mode}`)));

export const prepareReads = (sql: CReadSql) => readSetup(sql) + `
PREPARE newer(uuid,uuid,bigint,uuid,bigint,bigint,bigint,bool,uuid) AS ${sql.newer};`;
const stats = `SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY name),'[]')
 FROM (SELECT name, generic_plans, custom_plans FROM pg_prepared_statements) p;`;

interface PreparedCounter { name: ReadQuery; generic_plans: number; custom_plans: number }
export function requirePlanCounters(point: CPoint, repetitions: number, counters: PreparedCounter[]) {
  if (counters.length !== 3) throw new Error('missing prepared read evidence');
  for (const query of ['counts', 'projection', 'newer'] as const) {
    const counter = counters.find(row => row.name === query);
    const expected = readStages(point).length * readCases(point).filter(cell => cell.query === query).length * (1 + repetitions);
    if (!counter || counter.generic_plans !== expected || counter.custom_plans !== expected) {
      throw new Error(`unexpected prepared plan counts for ${query}`);
    }
  }
}

async function args(session: Pick<Session, 'query'>, index: number, transaction: string) {
  return JSON.parse(await session.query(`${transaction}${argsQuery.replaceAll(member, memberId(index))} COMMIT;`)) as {
    org: string; member: string; revision: number; channel: string; w: number; channels: string;
  };
}

export async function readTrial(db: Pick<Database, 'sql'>, name: string, writer: Pick<Session, 'query'>, baselineReader: Pick<Session, 'query'>,
    point: CPoint, sql: CReadSql, repetitions: number, topicFile: (stage: string) => string, fail: RecordFailure) {
  const read = await collectReadTrial(db, name, writer, baselineReader, point, sql, topicFile, {
    captures: repetitions,
    onCapture: cell => stopOnPlanFailure(fail, cell.flags, cell),
    capture: ({ stage, cell, mode, plans, flags }): ReadTrialCell => ({ cell: `${stage}/${cell}/${mode}`, plans,
      sampleMs: plans.map(([p]) => p['Execution Time']), flags }),
  });
  return { ...read, cacheCondition: 'One unmeasured EXPLAIN ANALYZE immediately precedes each timed cell; no cache flush.' };
}

interface CapturedCell {
  stage: string;
  cell: string;
  mode: typeof modes[number];
  plans: Plan[][];
  flags: ReturnType<typeof cPlanFlags>;
}

export async function collectReadTrial<T>(db: { sql(sql: string, name: string): string | Promise<string> }, name: string,
    writer: Pick<Session, 'query'>, baselineReader: Pick<Session, 'query'>, point: CPoint, sql: CReadSql, topicFile: (stage: string) => string,
    plans?: { captures: number; capture: (cell: CapturedCell) => T; onStage?: (stage: string) => void; onCapture?: (cell: CapturedCell) => void }, transaction = begin) {
  await writer.query(`${transaction}${postGrant(point.topics, frontier(point), false, true)} COMMIT;`);
  await db.sql('ANALYZE;', name);
  if (plans) await writer.query(prepareReads(sql));
  const cases = readCases(point);
  const values = new Map<number, Awaited<ReturnType<typeof args>>>();
  for (const index of new Set(cases.map(c => c.memberIndex))) values.set(index, await args(writer, index, transaction));
  const oracle: Record<string, unknown> = {};
  const reads: T[] = [];
  const bindings: Record<string, string> = {};
  for (const stage of readStages(point)) {
    if (stage !== 'baseline') {
      const subset = stage === 'sparse' ? '%10=0' : '%100<>1';
      for (const index of values.keys()) {
        const mark = sparse.replaceAll(member, memberId(index)).replace('%10=0', subset);
        await writer.query(`${transaction}${mark} COMMIT;`);
      }
      await db.sql('ANALYZE;', name);
    }
    plans?.onStage?.(stage);
    if (stage === 'baseline') await snapshotTopicPositions(baselineReader, normalizedTopics, transaction);
    oracle[`${stage}/parents`] = JSON.parse(await writer.query(`${transaction}${normalizedParents} COMMIT;`));
    for (const cell of cases) {
      const a = values.get(cell.memberIndex)!;
      const channelIds = a.channels.slice(1, -1).split(',');
      const allChannels = `'${a.channels}'::uuid[]`;
      const identity = [`'${a.org}'::uuid`, `'${a.member}'::uuid`, String(a.revision)];
      const old = cell.window === 'old';
      const w = old ? frontier(point) + 1 + Math.floor(point.topics / 2) : a.w;
      const limit = 51;
      const query = cell.query;
      const queryArgs = (id: string, max: number) => query === 'counts' ? [...identity, allChannels]
        : [...identity, `'${id}'::uuid`, String(w),
          old ? String(query === 'newer' ? Math.max(0, frontier(point) - 1) : w) : 'NULL::bigint',
          String(max), String(!old), 'NULL::uuid'];
      const parameters = queryArgs(a.channel, limit);
      bindings[cell.name] = `${query}(${parameters.join(',')})`;
      const oracleChannels = query === 'counts' ? [a.channel] : channelIds;
      const rows = [];
      // Old W precedes the post-grant main Messages. The access probe can add
      // one row to the Topic fixtures, leaving one extra slot to detect truncation.
      const oracleLimit = old ? point.topics + 2 : 2147483647;
      const order = old ? 'q.last_seq' : 'to_jsonb(q)::text COLLATE "C"';
      for (const id of oracleChannels) {
        const literals = queryArgs(id, oracleLimit);
        const bound = sql[query].replace(/\$(\d+)/g, (_, n: string) => literals[Number(n) - 1]);
        const json = await writer.query(`${transaction}
SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY ${order}),'[]')
FROM (${bound}) q; COMMIT;`);
        const result = JSON.parse(json);
        if (old && result.length >= oracleLimit) throw new Error(`fixed-W oracle exceeded fixture row bound for ${cell.name}`);
        rows.push(result);
      }
      oracle[`${stage}/${cell.name}`] = rows;
      if (!plans) continue;
      for (const mode of modes) {
        const explain = `${begin} SET LOCAL plan_cache_mode='force_${mode}_plan';
EXPLAIN (ANALYZE,BUFFERS,TIMING OFF,SETTINGS,FORMAT JSON) EXECUTE ${bindings[cell.name]}; COMMIT;\n`;
        await writer.query(explain);
        const captured: Plan[][] = [];
        const flags: ReturnType<typeof cPlanFlags> = [];
        for (let sample = 0; sample < plans.captures; sample++) {
          const documentsForSample = documents(await writer.query(explain)) as Plan[][];
          const plan = documentsForSample[0]?.[0];
          if (documentsForSample.length !== 1 || !plan?.Plan ||
              !Number.isFinite(plan['Execution Time']) || plan['Execution Time'] < 0) {
            throw new Error('missing or invalid read plan');
          }
          const sampleFlags = cPlanFlags(plan, query === 'counts' ? 'counts' : 'projection', point.topics, channelIds.length, limit);
          plans.onCapture?.({ stage, cell: cell.name, mode, plans: documentsForSample, flags: sampleFlags });
          captured.push(...documentsForSample);
          flags.push(...sampleFlags);
        }
        reads.push(plans.capture({ stage, cell: cell.name, mode, plans: captured,
          flags: flags.filter((f, i) => flags.findIndex(g => g.kind === f.kind && g.node === f.node && g.detail === f.detail) === i) }));
      }
    }
    if (stage !== 'baseline') {
      await snapshotTopicPositions(writer, normalizedTopics, transaction);
      oracle[`${stage}/topic-positions`] = await captureTopicPositions(writer, topicFile(stage));
    }
  }
  oracle['baseline/topic-positions'] = await captureTopicPositions(baselineReader, topicFile('baseline'));
  const preparedStatements: PreparedCounter[] = plans ? JSON.parse(await writer.query(stats)) : [];
  if (plans) requirePlanCounters(point, plans.captures, preparedStatements);
  return { reads, oracle, bindings, preparedStatements };
}

export const ownerCounts = `counts(${org},${memberId(0)},0,ARRAY[${channel}])`;
