const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const duration = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 0;
const nullableTime = (n: unknown): n is number | null => n === null || duration(n);
const queryId = (id: unknown): id is string => typeof id === 'string' && /^-?\d{1,20}$/.test(id);
const identifier = (name: unknown): name is string => typeof name === 'string' && /^[a-zA-Z_][a-zA-Z_0-9]{0,62}$/.test(name);
const oneOf = (value: unknown, names: readonly string[]) => typeof value === 'string' && names.includes(value) ? value : 'other';

const backendTypes = ['autovacuum launcher', 'autovacuum worker', 'background writer', 'checkpointer', 'client backend',
  'io worker', 'logical replication launcher', 'logical replication worker', 'parallel worker', 'startup',
  'walreceiver', 'walsender', 'walwriter'];
const states = ['active', 'disabled', 'fastpath function call', 'idle', 'idle in transaction', 'idle in transaction (aborted)'];
const waitTypes = ['Activity', 'BufferPin', 'Client', 'Extension', 'InjectionPoint', 'IO', 'IPC', 'Lock', 'LWLock', 'Timeout'];

type CountsStatement = { queryId: string; sinceMs: number; calls: number; execMs: number };
export type PostgresSample = ReturnType<typeof parsePostgresSample>;

export function parsePostgresSample(raw: string) {
  const { at, resetMs, dealloc, activity, counts } = JSON.parse(raw);
  if (!duration(at) || !nullableTime(resetMs) || !count(dealloc) || !Array.isArray(activity) || !Array.isArray(counts))
    throw new Error('Invalid supplemental PostgreSQL sample');
  const backends = activity.map(({ backend, state, type, event, id, n }) => {
    if (!(id === null || queryId(id)) || !count(n)) throw new Error('Invalid all-backend activity row');
    return { backend: oneOf(backend, backendTypes), state: state === null ? null : oneOf(state, states),
      waitType: type === null ? null : oneOf(type, waitTypes),
      waitEvent: event === null ? null : type !== 'Extension' && identifier(event) ? event : 'other',
      queryId: id, count: n };
  });
  const statements = counts.map(({ id, sinceMs, calls, execMs }): CountsStatement => {
    if (!queryId(id) || !duration(sinceMs) || !count(calls) || !duration(execMs))
      throw new Error('Invalid Channel-list counts statement row');
    return { queryId: id, sinceMs, calls, execMs };
  });
  if (new Set(statements.map(row => row.queryId)).size !== statements.length)
    throw new Error('Duplicate Channel-list counts statement ID');
  return { at, resetMs, dealloc, backends, statements };
}

export function channelListCountsDelta(before: PostgresSample, after: PostgresSample) {
  const statsReset = before.resetMs !== after.resetMs;
  const evicted = before.dealloc !== after.dealloc;
  const prior = new Map(before.statements.map(row => [row.queryId, row]));
  const next = new Map(after.statements.map(row => [row.queryId, row]));
  const rows = [...new Set([...prior.keys(), ...next.keys()])].map(queryId => {
    const a = prior.get(queryId), b = next.get(queryId);
    const values = (status: 'ok' | 'reset' | 'missing', calls: number | null = null, execMs: number | null = null) => ({
      queryId, status, calls, execMs, meanExecMs: calls && execMs !== null ? execMs / calls : null,
    });
    if (statsReset || (a && b && (a.sinceMs !== b.sinceMs || b.calls < a.calls || b.execMs < a.execMs))) return values('reset');
    if (!b || (!a && (evicted || b.sinceMs < before.at))) return values('missing');
    return values('ok', b.calls - (a?.calls ?? 0), b.execMs - (a?.execMs ?? 0));
  });
  return { fromMs: before.at, toMs: after.at, statsReset, evicted, rows };
}

export function parseTableSample(raw: string) {
  const { at, logAutovacuumMinDurationMs, tables } = JSON.parse(raw);
  if (!duration(at) || !(count(logAutovacuumMinDurationMs) || logAutovacuumMinDurationMs === -1) || !Array.isArray(tables))
    throw new Error('Invalid PostgreSQL table sample');
  return { at, logAutovacuumMinDurationMs, tables: tables.map(({ schema, table, inserted, updated, hotUpdated, deleted,
    live, dead, autovacuumCount, autoanalyzeCount, lastAutovacuumMs, lastAutoanalyzeMs }) => {
    if (!identifier(schema) || !identifier(table) ||
        ![inserted, updated, hotUpdated, deleted, live, dead, autovacuumCount, autoanalyzeCount].every(count) ||
        !nullableTime(lastAutovacuumMs) || !nullableTime(lastAutoanalyzeMs)) throw new Error('Invalid PostgreSQL table row');
    return { schema, table, inserted, updated, hotUpdated, deleted, live, dead,
      autovacuumCount, autoanalyzeCount, lastAutovacuumMs, lastAutoanalyzeMs };
  }) };
}

// Project known PostgreSQL events. Statement text, error details and unrecognised continuations never reach disk.
export function redactPostgresLog(raw: string) {
  const time = '\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z';
  const entry = new RegExp(`^(${time} \\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}\\.\\d+ (?:UTC|GMT) \\[\\d+\\] (?:LOG|NOTICE|WARNING|ERROR|FATAL|PANIC):) +(.+)$`);
  const continuation = new RegExp(`^${time} \\t(.+)$`);
  // PostgreSQL 18.6 prints "reads" for both operations; releases before 17 print "misses", accepted so a version
  // change cannot silently drop the line. Per-index lines carry names.
  const stats = [
    /^pages: \d+ removed, \d+ remain, \d+ scanned \(\d+\.\d{2}% of total\), \d+ eagerly scanned$/,
    /^tuples: \d+ removed, \d+ remain, \d+ are dead but not yet removable$/,
    /^tuples missed: \d+ dead from \d+ pages not removed due to cleanup lock contention$/,
    /^removable cutoff: \d+, which was -?\d+ XIDs old when operation ended$/,
    /^new relfrozenxid: \d+, which is -?\d+ XIDs ahead of previous value$/,
    /^new relminmxid: \d+, which is -?\d+ MXIDs ahead of previous value$/,
    /^frozen: \d+ pages from table \(\d+\.\d{2}% of total\) had \d+ tuples frozen$/,
    /^visibility map: \d+ pages set all-visible, \d+ pages set all-frozen \(\d+ were all-visible\)$/,
    /^index scan (?:not )?needed: \d+ pages from table \(\d+\.\d{2}% of total\) had \d+ dead item identifiers removed$/,
    /^index scan bypassed(?: by failsafe)?: \d+ pages from table \(\d+\.\d{2}% of total\) have \d+ dead item identifiers$/,
    /^delay time: \d+\.\d{3} ms$/,
    /^I\/O timings: read: \d+\.\d{3} ms, write: \d+\.\d{3} ms$/,
    /^avg read rate: \d+\.\d{3} MB\/s, avg write rate: \d+\.\d{3} MB\/s$/,
    /^buffer usage: \d+ hits, \d+ (?:reads|misses), \d+ dirtied$/,
    /^WAL usage: \d+ records, \d+ full page images, \d+ bytes, \d+ buffers full$/,
    /^system usage: CPU: user: \d+\.\d{2} s, system: \d+\.\d{2} s, elapsed: \d+\.\d{2} s$/,
  ];
  const lines: string[] = [];
  let vacuumEvents = 0, redactedLines = 0, inVacuum = false;
  for (const line of raw.trimEnd().split('\n')) {
    if (!line) continue;
    const header = entry.exec(line);
    if (header) {
      const maintenance = /^(automatic (?:(?:aggressive )?vacuum(?: to prevent wraparound)?|analyze) of table "[a-zA-Z_0-9]{1,63}\.[a-zA-Z_0-9]{1,63}\.[a-zA-Z_0-9]{1,63}")(?:: (index scans: \d+)\b)?/.exec(header[2]);
      inVacuum = maintenance !== null;
      if (maintenance) {
        vacuumEvents++;
        lines.push(`${header[1]} ${maintenance[1]}${maintenance[2] ? ': ' + maintenance[2] : ''}`);
      } else {
        lines.push(`${header[1]} [detail redacted]`);
        redactedLines++;
      }
    } else {
      const detail = continuation.exec(line)?.[1];
      if (!detail) inVacuum = false;
      if (inVacuum && detail && stats.some(pattern => pattern.test(detail))) {
        lines.push(line);
      } else {
        redactedLines++;
      }
    }
  }
  return { lines, vacuumEvents, redactedLines };
}
