import type { Route } from './plan.ts';

export type Statement = {
  queryid: string;
  query: string;
  calls: number;
  total_exec_time: number;
  mean_exec_time: number;
  rows: number;
  shared_blk_read_time: number;
  shared_blk_write_time: number;
};

export const categories = [
  'Session/auth', 'authorization/visibility', 'tenant setup', 'watermark', 'snapshot page',
  'snapshot read position', 'snapshot authors', 'snapshot Channel list', 'snapshot history generation', 'transaction control',
  'background/connection', 'other',
] as const;
type Category = typeof categories[number];

const normalize = (query: string) => query.toLowerCase().replace(/\s+/g, ' ').trim();
const scoped = (query: string) => query.startsWith('with fukulow_context as materialized');
const resolution = (query: string) => query.startsWith('select s.account_id,') && query.includes('from account_sessions s');
const snapshotBegin = (query: string) => query.startsWith('begin isolation level repeatable read read only');
const tenant = (query: string) => query.startsWith('select set_config(');
export const commit = (query: string) => /^commit\b/.test(normalize(query));
export const rollback = (query: string) => /^rollback\b/.test(normalize(query));
export const begin = (query: string) => /^begin\b/.test(normalize(query));

export function classify(sql: string): Category {
  const query = normalize(sql);
  if (/^(insert|update|delete)\b/.test(query) || /^select (1\s*;?$|\$1\s*;?$|current_setting\(|(?:public\.)?fukulow_)/.test(query)) {
    return 'background/connection';
  }
  if (begin(query) || commit(query) || rollback(query) || query.startsWith('set transaction')) return 'transaction control';
  if (query.includes('pg_advisory_xact_lock') || /^select seq from channel_message_sequences\b/.test(query)) return 'watermark';
  if (/\b(?:from|join) account_sessions\b/.test(query)) return 'Session/auth';
  if (tenant(query)) return 'tenant setup';
  if (query.startsWith('with unread_topics as materialized') ||
      (query.startsWith('select c.channel_id, coalesce(s.seq,') && query.includes('as main_unread_count')) ||
      query.startsWith('select c.id, c.name, c.visibility, u.role') ||
      /\b(?:from|join) (?:member_sections|member_section_placements|member_section_generations)\b/.test(query)) {
    return 'snapshot Channel list';
  }
  if (query.startsWith('select history_generation')) return 'snapshot history generation';
  if (/\b(?:from|join) (?:messages|topics)\b/.test(query) ||
      /^select (?:seq, )?mutation_seq\b/.test(query)) return 'snapshot page';
  if (query.includes('as deactivated from users') && query.includes('id=any(')) return 'snapshot authors';
  if (/\b(?:from|join) channel_read_positions\b/.test(query)) return 'snapshot read position';
  if (query.includes('select visible from (') || query.includes('as visible') ||
      /\bleft join channels\b/.test(query)) return 'authorization/visibility';
  return 'other';
}

export function summarizeStatements(statements: Statement[], samples: number) {
  const rows = statements.map((statement) => ({ ...statement, category: classify(statement.query) }));
  const totals = categories.map((category) => {
    const selected = rows.filter((row) => row.category === category);
    return {
      category,
      callsPerRequest: selected.reduce((sum, row) => sum + row.calls, 0) / samples,
      execMsPerRequest: selected.reduce((sum, row) => sum + row.total_exec_time, 0) / samples,
      rowsPerRequest: selected.reduce((sum, row) => sum + row.rows, 0) / samples,
      sharedIoMsPerRequest: selected.reduce((sum, row) => sum + row.shared_blk_read_time + row.shared_blk_write_time, 0) / samples,
    };
  });
  const requestTotals = totals.filter(({ category }) => category !== 'background/connection');
  const explicit = (predicate: (query: string) => boolean) =>
    statements.filter((row) => predicate(row.query)).reduce((sum, row) => sum + row.calls, 0) / samples;
  return {
    rows, totals,
    callsPerRequest: requestTotals.reduce((sum, row) => sum + row.callsPerRequest, 0),
    execMsPerRequest: requestTotals.reduce((sum, row) => sum + row.execMsPerRequest, 0),
    explicitTransactionsPerRequest: { begin: explicit(begin), commit: explicit(commit), rollback: explicit(rollback) },
  };
}

export function timelineSavings(statements: Statement[], samples: number, route: Route) {
  function unit(predicate: (query: string) => boolean, expectedCalls: number) {
    const matches = statements.filter((row) => predicate(normalize(row.query)));
    const calls = matches.reduce((sum, row) => sum + row.calls, 0);
    return calls === expectedCalls * samples ? matches.reduce((sum, row) => sum + row.total_exec_time, 0) / calls : null;
  }
  const session = unit(resolution, 1);
  const beforeBarrier = unit((query) => scoped(query) && (route === 'channel'
    ? query.includes('select visible from (')
    : query.includes('select c.id from (') && query.includes('left join channels')), 1);
  const beginMs = unit(snapshotBegin, 2);
  // Both snapshots are READ ONLY and end with ROLLBACK; only the watermark barrier commits.
  const rollbackMs = unit(rollback, 2);
  const tenantMs = unit(tenant, 2);
  const transaction = beginMs === null || rollbackMs === null || tenantMs === null ? null : beginMs + tenantMs + rollbackMs;
  // Root's pre-barrier SELECT also chooses the candidate, so even the upper bound keeps it.
  const extraVisibility = beforeBarrier === null || route === 'channel' ? beforeBarrier : 0;
  // Guarantee-preserving: the pre-barrier visibility check stays, so a denied request never reaches the barrier.
  // It is still matched: a missing pre-barrier statement means the request shape is not the expected one.
  const retainedMs = session === null || transaction === null || beforeBarrier === null ? null : session + 2 * transaction;
  return {
    sessionMs: session, preBarrierMs: beforeBarrier, extraVisibilityMs: extraVisibility,
    authTransactionMs: transaction, separatePageTransactionMs: transaction,
    retainedMs,
    // Theoretical upper bound: also drops the Channel pre-barrier check, which today's authorization order needs.
    upperBoundMs: retainedMs === null || extraVisibility === null ? null : retainedMs + extraVisibility,
  };
}
