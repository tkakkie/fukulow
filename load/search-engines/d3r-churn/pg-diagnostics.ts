import { spawn } from 'node:child_process';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { db, full } from './design.ts';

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
    'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', db];
}

function connection(container: string) {
  const child = spawn('docker', diagnosticArgs(container), {stdio: ['pipe', 'pipe', 'ignore']});
  let pending: ((value?: string) => void) | undefined;
  let dead = false;
  let chunks: Buffer[] = [];
  let bytes = 0;
  const close = () => {
    dead = true;
    pending?.();
    child.stdin.destroy();
    child.stdout.destroy();
    child.kill('SIGKILL');
  };
  child.on('error', close);
  child.once('close', close);
  child.stdin.on('error', close);
  child.stdout.on('error', close);
  child.stdout.on('data', (chunk: Buffer) => {
    if (!pending) return close();
    bytes += chunk.length;
    if (bytes > pgDiagnostics.maxRowBytes + 1) return close();
    chunks.push(chunk);
    if (chunk.at(-1) !== 10) return;
    const line = Buffer.concat(chunks, bytes).toString('utf8').trimEnd();
    chunks = [];
    bytes = 0;
    pending(line);
  });
  return {close, read(signal: AbortSignal) {
    return new Promise<string | undefined>(resolve => {
      if (dead || signal.aborted) return resolve(undefined);
      const deadline = setTimeout(close, pgDiagnostics.requestMs);
      const abort = () => close();
      signal.addEventListener('abort', abort, {once: true});
      pending = value => {
        clearTimeout(deadline);
        signal.removeEventListener('abort', abort);
        pending = undefined;
        resolve(value);
      };
      child.stdin.write(statsSql);
    });
  }};
}

export async function sampleDiagnostics(container: string, destination: string, seconds: number,
  started: number, signal: AbortSignal, connect = connection, create: (path: string) => Promise<Pick<Awaited<ReturnType<typeof open>>, 'close'> & {write: (line: string) => Promise<{bytesWritten: number}>}> =
    path => open(path, 'wx', 0o600),
  now = () => performance.now(), pause = (ms: number) => delay(ms, undefined, {signal})) {
  let recorded = 0;
  let skipped = 0;
  let status: 'complete' | 'stopped' | 'connection or query failed' | 'sample exceeded bounds' | 'artifact I/O failed' = 'stopped';
  let session: ReturnType<typeof connection> | undefined;
  let file: Awaited<ReturnType<typeof create>> | undefined;
  try {
    file = await create(destination);
    if (signal.aborted) return {status, recorded, skipped};
    session = connect(container);
    for (let second = 0; second < seconds; second++) {
      const due = started + second * pgDiagnostics.intervalMs;
      const remaining = due - now();
      if (remaining > 0) await pause(remaining);
      if (signal.aborted) break;
      const atMs = now();
      if (atMs >= due + pgDiagnostics.intervalMs) {
        skipped++;
        continue;
      }
      const raw = await session.read(signal);
      if (signal.aborted) break;
      if (raw === undefined) { status = 'connection or query failed'; break; }
      if (raw.length === 0 || raw[0] !== '{' || Buffer.byteLength(raw) > pgDiagnostics.maxRowBytes || raw.includes('\n')) {
        status = 'sample exceeded bounds';
        break;
      }
      const line = `{"second":${second},"monoMs":${atMs},"sample":${raw}}\n`;
      const {bytesWritten} = await file.write(line);
      if (bytesWritten !== Buffer.byteLength(line)) { status = 'artifact I/O failed'; break; }
      recorded++;
    }
    if (recorded + skipped === seconds) status = 'complete';
  } catch {
    if (!signal.aborted) status = file && !session ? 'connection or query failed' : 'artifact I/O failed';
  } finally {
    try { session?.close(); } catch { status = 'connection or query failed'; }
    try { await file?.close(); } catch { status = 'artifact I/O failed'; }
  }
  return {status, recorded, skipped};
}
