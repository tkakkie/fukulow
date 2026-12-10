import { readFileSync } from 'node:fs';
import type { Access, Page, Statement } from './evidence.ts';
import type { Stack } from './stack.ts';

export function cpuSeconds(cgroup: string) {
  const value = /^usage_usec (\d+)$/m.exec(readFileSync(`${cgroup}/cpu.stat`, 'utf8'))?.[1];
  if (value === undefined) throw new Error('Missing cgroup CPU seconds');
  return Number(value) / 1e6;
}

type Snapshot = { reset: string; dealloc: number; statements: Statement[] };
export function statements(sql: Stack['sql']): Snapshot {
  return JSON.parse(sql(`
    SELECT json_build_object('reset', i.stats_reset, 'dealloc', i.dealloc, 'statements', COALESCE((
      SELECT json_agg(row_to_json(s) ORDER BY queryid)
      FROM (SELECT queryid::text, query, calls, total_exec_time FROM pg_stat_statements
        WHERE dbid=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND userid='fukulow_app'::regrole AND toplevel) s
    ), '[]'::json))
    FROM pg_stat_statements_info i;`));
}

export function statementDelta(before: Snapshot, after: Snapshot): Statement[] {
  if (before.reset !== after.reset || before.dealloc !== after.dealloc) throw new Error('Statement stats reset or lost entries');
  const prior = new Map(before.statements.map(row => [row.queryid, row]));
  if (before.statements.some(row => !after.statements.some(current => current.queryid === row.queryid))) {
    throw new Error('Statement stats lost an entry');
  }
  return after.statements.flatMap(row => {
    const old = prior.get(row.queryid);
    const calls = row.calls - (old?.calls ?? 0);
    const total_exec_time = row.total_exec_time - (old?.total_exec_time ?? 0);
    if (calls < 0 || total_exec_time < 0) throw new Error('Statement stats went backwards');
    return calls ? [{ ...row, calls, total_exec_time }] : [];
  });
}

export function accessLogs(raw: string, pages: Page[], start: number) {
  const reads = new Map(pages.flatMap((page, index) => page.reads.map(read => [read.id, { read, page: index }] as const)));
  const matched = new Set<string>();
  const access: Access[] = [];
  const problems: string[] = [];
  for (const line of raw.split('\n')) {
    if (!line.trim()) continue;
    const row = JSON.parse(line);
    if (!row.logger?.startsWith('http.log.access') || row.request?.method !== 'GET') continue;
    const uri = new URL(row.request.uri, 'http://localhost');
    const channel = /^\/api\/v1\/orgs\/[^/]+\/channels\/([^/]+)\/events$/.exec(uri.pathname)?.[1];
    if (!channel && uri.pathname !== '/api/v1/me') continue;
    const id: string = row.request.headers?.['X-Notify413-Read']?.[0] ?? '';
    const entry = reads.get(id);
    if (!entry && row.ts * 1000 - row.duration * 1000 < start - 2) continue;
    if (!entry || matched.has(id) || entry.read.channel !== channel || entry.read.status !== row.status ||
        !Number.isFinite(row.ts) || !Number.isFinite(row.duration) || row.duration < 0 || row.status < 100 || row.status > 599) {
      if (problems.length === 0) problems.push('Browser and Caddy request records disagree');
    }
    matched.add(id);
    access.push({ id, page: entry?.page ?? -1, channel, status: row.status, ms: row.duration * 1000,
      at: (row.ts - row.duration) * 1000, end: row.ts * 1000, gated: entry?.read.gated });
  }
  if (matched.size !== reads.size || [...reads.keys()].some(id => !matched.has(id))) problems.push('Missing Caddy request records');
  return { access, problems };
}
