import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Arm, Endpoint, Route } from './plan.ts';
import type { RequestSample } from './replay.ts';
import { classify, summarizeStatements, type Statement } from './statements.ts';

type Stats = { commits: number; rollbacks: number; statements: Statement[] };
const flushMs = 2200;
const stats = `
SELECT json_build_object(
    'commits', d.xact_commit, 'rollbacks', d.xact_rollback,
    'statements', COALESCE((
      SELECT json_agg(row_to_json(s) ORDER BY s.queryid)
      FROM (SELECT queryid::text, query, calls, total_exec_time, mean_exec_time, rows,
                   shared_blk_read_time, shared_blk_write_time
            FROM pg_stat_statements
            WHERE dbid=d.datid AND userid='fukulow_app'::regrole AND toplevel) s
    ), '[]'::json)
)
FROM pg_stat_database d WHERE datname=current_database();`;

export async function attribute(sql: (query: string) => string, route: Route, endpoint: Endpoint, arm: Arm,
  samples: number, measure: () => Promise<RequestSample>, signal: AbortSignal) {
  async function batch(count: number) {
    // SELECT resets globally only in this arm's disposable PostgreSQL instance.
    sql('SELECT pg_stat_statements_reset();');
    const before: Stats = JSON.parse(sql(stats));
    const timing: RequestSample[] = [];
    for (let i = 0; i < count; i++) timing.push(await measure());
    // pg_stat_database aggregates asynchronously. The idle batch shows the observer/background floor.
    await delay(flushMs, undefined, { signal });
    const after: Stats = JSON.parse(sql(stats));
    return { timing, statements: after.statements, commits: after.commits - before.commits, rollbacks: after.rollbacks - before.rollbacks };
  }

  // Let existing backends reload the GUC and warm the isolated workload before the reset.
  for (let i = 0; i < 5; i++) await measure();
  const idle = await batch(0);
  const measured = await batch(samples);
  const session = measured.statements.filter((row) => classify(row.query) === 'Session/auth');
  assert.ok(session.some((row) => row.calls === samples && /select s\.account_id,/i.test(row.query)),
    `Incomplete pg_stat_statements collection for ${arm} ${route} ${endpoint}`);
  return {
    arm, route, endpoint, samples,
    databaseTransactions: {
      observed: { commits: measured.commits, rollbacks: measured.rollbacks },
      idle: { commits: idle.commits, rollbacks: idle.rollbacks },
      observedPerRequest: { commits: measured.commits / samples, rollbacks: measured.rollbacks / samples },
    },
    idleStatements: idle.statements,
    timing: measured.timing,
    ...summarizeStatements(measured.statements, samples),
  };
}

export type Attribution = Awaited<ReturnType<typeof attribute>>;
