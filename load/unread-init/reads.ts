import type { Database, Session } from './database.ts';
import type { Point, ReadSample } from './model.ts';
import { buffers, documents, planFlags, type Plan } from './plans.ts';
import { begin, baselineRows, postGrant, sparse, readSetup, argsQuery, readArgs, readQueries } from './sql.ts';
import { captureTopicPositions, snapshotTopicPositions } from './topic-positions.ts';

export const stages = ['baseline', 'sparse'] as const;
export const queries = ['counts', 'projection'] as const;
export const modes = ['custom', 'generic'] as const;
export const readCells = stages.flatMap(stage => queries.flatMap(query => modes.map(mode => `${stage}/${query}/${mode}`)));
export interface PairedReads {
  sql: ReturnType<typeof readQueries>;
  repetitions: number;
  topicPositionPath: (stage: typeof stages[number]) => string;
}

export interface ReadSessionEvidence {
  cacheCondition: string;
  preparedStatements: { name: string; generic_plans: number; custom_plans: number }[];
}

export async function measureReads(db: Pick<Database, 'sql'>, name: string, writer: Pick<Session, 'query'>, point: Point, initial: number,
    lazy: boolean, baselines: unknown, paired?: PairedReads & { baselineReader: Pick<Session, 'query'> }) {
  const sql = paired?.sql ?? readQueries(lazy);
  await writer.query(`${begin}${postGrant(point.topics, initial, !paired)} COMMIT;`);
  if (paired) db.sql('ANALYZE;', name);
  await writer.query(readSetup(sql));
  const values = JSON.parse(await writer.query(`${begin}${argsQuery} COMMIT;`)) as Record<string, string | number>;
  const args = readArgs(values);
  const channelIds = String(values.channels).slice(1, -1).split(',');
  const oracle: Record<string, unknown> = { baselines };
  const reads: ReadSample[] = [];
  const readPlans = [];
  for (const stage of stages) {
    if (stage === 'sparse') {
      // Hold the pre-mark snapshot without scanning its Topic rows until both stages are timed.
      if (paired) await snapshotTopicPositions(paired.baselineReader);
      await writer.query(`${begin}${sparse} COMMIT;${paired ? '' : ' ANALYZE;'}`);
      if (paired) {
        db.sql('ANALYZE;', name);
        oracle['sparse/baselines'] = JSON.parse(await writer.query(`${begin}${baselineRows} COMMIT;`));
      }
    }
    for (const query of queries) {
      const projectionChannels = paired && query === 'projection' ? channelIds : [String(values.channel)];
      const rows = [];
      for (const channel of projectionChannels) {
        // postGrant sets the same W on every fixture Channel.
        const literal = [`'${values.org}'::uuid`, `'${values.member}'::uuid`, String(values.revision),
          `'${channel}'::uuid`, String(values.w), 'NULL::bigint', '2147483647', 'true', 'NULL::uuid'];
        const bound = sql[query].replace(/\$(\d+)/g, (_, n: string) => query === 'counts' && n === '4'
          ? `'${values.channels}'::uuid[]` : literal[Number(n) - 1]);
        const order = `to_jsonb(q)::text${paired ? ' COLLATE "C"' : ''}`;
        rows.push(JSON.parse(await writer.query(`${begin} SELECT coalesce(jsonb_agg(to_jsonb(q) ORDER BY ${order}),'[]') FROM (${bound})q; COMMIT;`)));
      }
      oracle[`${stage}/${query}`] = paired && query === 'projection' ? rows : rows[0];
      for (const mode of modes) {
        const settings = paired ? ',TIMING OFF,SETTINGS' : '';
        const explain = `${begin} SET LOCAL plan_cache_mode='force_${mode}_plan'; EXPLAIN (ANALYZE,BUFFERS${settings},FORMAT JSON) EXECUTE ${query}${args[query]}; COMMIT;\n`;
        await writer.query(explain);
        const explained = documents(await writer.query(explain.repeat(paired?.repetitions ?? 1))) as Plan[][];
        if (explained.length !== (paired?.repetitions ?? 1)) throw new Error('missing timed read plans');
        for (const plan of explained) {
          const parsed = plan[0];
          reads.push({ stage, query, mode, ms: parsed['Execution Time'], buffers: buffers(parsed) });
          const flags = paired ? planFlags(parsed, query, point.topics, channelIds.length) : undefined;
          readPlans.push({ stage, query, mode, plan, flags });
        }
      }
    }
  }
  const readSession: ReadSessionEvidence | undefined = paired && {
    cacheCondition: 'Warm: one untimed EXPLAIN ANALYZE immediately before each timed stage/query/plan-mode cell. No cache flush.',
    preparedStatements: JSON.parse(await writer.query(`SELECT coalesce(jsonb_agg(to_jsonb(p) ORDER BY name), '[]')
FROM (SELECT name, generic_plans, custom_plans FROM pg_prepared_statements WHERE name IN ('counts', 'projection')) p;`)),
  };
  if (paired) {
    oracle['baseline/topic-positions'] = await captureTopicPositions(paired.baselineReader, paired.topicPositionPath('baseline'));
    await snapshotTopicPositions(writer);
    oracle['sparse/topic-positions'] = await captureTopicPositions(writer, paired.topicPositionPath('sparse'));
  }
  return { oracle, reads, readPlans, readSession };
}
