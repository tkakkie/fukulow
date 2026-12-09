import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { db, full } from './design.ts';
import { writeDiagnosticJson } from './diagnostic-artifact.ts';
import { diagnosticConnection, errorDetails, type DiagnosticConnectionStop } from './pg-diagnostics-session.ts';

export const pgDiagnostics = {
  // PostgreSQL 18.6 emits more than 8 KiB with the full pg_stat_io matrix.
  intervalMs: 1000, statementMs: 50, requestMs: 750, connectSeconds: 2, idleMs: 3000, maxRowBytes: 16 * 1024,
} as const;

const statsSql = `WITH sample AS (
  SELECT jsonb_build_object(
    'at', clock_timestamp(), 'lsn', pg_current_wal_insert_lsn(),
    'waits', (SELECT jsonb_agg(to_jsonb(a)) FROM (
      SELECT backend_type, state, wait_event_type, wait_event, count(*) AS count
      FROM pg_stat_activity WHERE pid <> pg_backend_pid() AND state IS DISTINCT FROM 'idle'
      GROUP BY 1, 2, 3, 4 ORDER BY 1, 2, 3, 4
    ) a),
    'ioColumns', ARRAY['backend_type', 'object', 'context', 'reads', 'read_bytes', 'read_time',
      'writes', 'write_bytes', 'write_time', 'extends', 'extend_bytes', 'hits', 'evictions', 'fsyncs', 'fsync_time', 'stats_reset'],
    'io', (SELECT jsonb_agg(jsonb_build_array(backend_type, object, context, reads, read_bytes, read_time,
      writes, write_bytes, write_time, extends, extend_bytes, hits, evictions, fsyncs, fsync_time, stats_reset)
      ORDER BY backend_type, object, context) FROM pg_stat_io),
    'wal', (SELECT to_jsonb(w) FROM pg_stat_wal w),
    'checkpointer', (SELECT to_jsonb(c) FROM pg_stat_checkpointer c),
    'vacuum', (SELECT jsonb_agg(to_jsonb(v) - 'datname') FROM pg_stat_progress_vacuum v
      WHERE datname = current_database())
  )::text AS body
)
SELECT CASE WHEN octet_length(body) <= ${pgDiagnostics.maxRowBytes} THEN body ELSE 'oversized' END
FROM sample;
`;
export { statsSql as diagnosticSql };

const pgOptions = [
  `statement_timeout=${pgDiagnostics.statementMs}`, `idle_session_timeout=${pgDiagnostics.idleMs}`,
  'default_transaction_read_only=on', 'work_mem=64kB', 'temp_file_limit=0', 'jit=off',
  'max_parallel_workers_per_gather=0',
];

export function diagnosticArgs(container: string) {
  // The existing client container is assigned the client cpuset by the harness.
  return ['exec', '-i', '-e', 'PGAPPNAME=churn_diagnostics', '-e', `PGCONNECT_TIMEOUT=${pgDiagnostics.connectSeconds}`,
    '-e', `PGOPTIONS=${pgOptions.map(option => '-c ' + option).join(' ')}`, container,
    'timeout', '--signal=KILL', `${Math.max(full.sendSeconds, full.modelSeconds) + 2}s`,
    'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=verbose', '-U', 'fukulow', '-d', db];
}

type Connection = {
  read: (signal: AbortSignal) => Promise<string | undefined>;
  close: () => void | Promise<DiagnosticConnectionStop>;
};
const connectDiagnostic = (container: string) => diagnosticConnection(diagnosticArgs(container), statsSql, pgDiagnostics);
type Artifact = Pick<Awaited<ReturnType<typeof open>>, 'close'> & {write: (line: string) => Promise<{bytesWritten: number}>};
type SampleTime = {second: number; monoMs: number};
type Status = 'complete' | 'stopped' | 'connection or query failed' | 'sample exceeded bounds' | 'artifact I/O failed';
export type SamplerStop = {
  status: Status;
  reason: string;
  recorded: number;
  skipped: number;
  startedMonoMs: number;
  stoppedMonoMs: number;
  lastRequested: SampleTime | null;
  lastSample: (SampleTime & {writtenMonoMs: number}) | null;
  connection?: DiagnosticConnectionStop;
  errors: {phase: string; error: ReturnType<typeof errorDetails>}[];
  abort: ReturnType<typeof errorDetails> | null;
};

export async function sampleDiagnostics(container: string, destination: string, seconds: number,
  started: number, signal: AbortSignal, connect: (container: string) => Connection = connectDiagnostic,
  create: (path: string) => Promise<Artifact> = path => open(path, 'wx', 0o600),
  now = () => performance.now(), pause = (ms: number) => delay(ms, undefined, {signal}),
  recordStop: (path: string, stop: SamplerStop) => Promise<void> = writeDiagnosticJson) {
  let recorded = 0;
  let skipped = 0;
  let status: Status = 'stopped';
  let reason = 'window-aborted';
  let phase = 'open-artifact';
  let session: Connection | undefined;
  let file: Artifact | undefined;
  let lastRequested: SamplerStop['lastRequested'] = null;
  let lastSample: SamplerStop['lastSample'] = null;
  const errors: SamplerStop['errors'] = [];
  try {
    file = await create(destination);
    if (signal.aborted) return {status, recorded, skipped};
    phase = 'open-connection';
    session = connect(container);
    for (let second = 0; second < seconds; second++) {
      phase = 'wait-for-sample';
      const due = started + second * pgDiagnostics.intervalMs;
      const remaining = due - now();
      if (remaining > 0) await pause(remaining);
      if (signal.aborted) break;
      const atMs = now();
      if (atMs >= due + pgDiagnostics.intervalMs) {
        skipped++;
        continue;
      }
      phase = 'read-sample';
      lastRequested = {second, monoMs: atMs};
      const raw = await session.read(signal);
      if (signal.aborted) break;
      if (raw === undefined) {
        status = 'connection or query failed';
        reason = 'no-sample-returned';
        break;
      }
      if (raw.length === 0 || raw[0] !== '{' || Buffer.byteLength(raw) > pgDiagnostics.maxRowBytes || raw.includes('\n')) {
        status = 'sample exceeded bounds';
        reason = raw === 'oversized' ? 'sql-row-size-limit' : 'invalid-sample-output';
        break;
      }
      phase = 'write-sample';
      const line = `{"second":${second},"monoMs":${atMs},"sample":${raw}}\n`;
      const {bytesWritten} = await file.write(line);
      if (bytesWritten !== Buffer.byteLength(line)) {
        status = 'artifact I/O failed';
        reason = 'partial-sample-write';
        break;
      }
      recorded++;
      lastSample = {...lastRequested, writtenMonoMs: now()};
    }
    if (recorded + skipped === seconds) {
      status = 'complete';
      reason = 'sample-schedule-complete';
    }
  } catch (error) {
    errors.push({phase, error: errorDetails(error)});
    if (!signal.aborted) {
      status = phase === 'open-connection' || phase === 'read-sample' ? 'connection or query failed' : 'artifact I/O failed';
      reason = 'exception';
    }
  } finally {
    const stoppedMonoMs = now();
    const abort = signal.aborted ? errorDetails(signal.reason) : null;
    let connection: DiagnosticConnectionStop | undefined;
    try { connection = await session?.close() || undefined; }
    catch (error) {
      errors.push({phase: 'close-connection', error: errorDetails(error)});
      status = 'connection or query failed';
      reason = 'close-connection-exception';
    }
    try { await file?.close(); }
    catch (error) {
      errors.push({phase: 'close-artifact', error: errorDetails(error)});
      status = 'artifact I/O failed';
      reason = 'close-artifact-exception';
    }
    if (reason === 'no-sample-returned' && connection?.failure) reason = connection.failure.reason;
    await recordStop(destination.replace(/\.jsonl$/, '') + '-stop.json', {status, reason, recorded, skipped,
      startedMonoMs: started, stoppedMonoMs, lastRequested, lastSample, connection, errors,
      abort});
  }
  return {status, recorded, skipped};
}
