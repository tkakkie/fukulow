import type { Statement } from './evidence.ts';

export function statementRoute(query: string) {
  const sql = query.trim().toLowerCase().replace(/\s+/g, ' ');
  if (sql === 'select email from accounts where id = $1' ||
      sql.startsWith('select o.organization_id, o.name, u.role from organizations o join users u')) return 'me';
  if (sql.includes('with candidates as (') && sql.includes('from channel_log') && sql.includes('and access.visible')) return 'events/replay';
  return 'shared or other';
}

export const routeStatements = (statements: Statement[]) => Object.fromEntries(
  (['me', 'events/replay', 'shared or other'] as const).map(route => {
    const rows = statements.filter(row => statementRoute(row.query) === route);
    return [route, { calls: rows.reduce((sum, row) => sum + row.calls, 0),
      executionMs: rows.reduce((sum, row) => sum + row.total_exec_time, 0) }];
  }),
);
