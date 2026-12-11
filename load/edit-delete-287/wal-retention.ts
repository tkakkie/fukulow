import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { freeBytes } from '../harness-core/host.ts';
import { waitReady } from '../harness-core/postgres.ts';
import type { RunStack } from './stack.ts';

const exec = promisify(execFile);
const slot = 'ed287_diagnostic';
const walLimitGiB = 4;
const GiB = 1024 ** 3;
const requiredFreeGiB = 8;
const cap = `${walLimitGiB}GB`;
const psql = ['psql', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', 'fukulow', '-d', 'fukulow'];

export async function configureRestoredDatabase(sql: RunStack['sql'], diagnostic: boolean, signal: AbortSignal) {
  if (!diagnostic) return;
  signal.throwIfAborted();
  sql(`ALTER SYSTEM SET max_slot_wal_keep_size = '${cap}';`);
  sql('SELECT pg_reload_conf();');
  await waitReady(() => {
    signal.throwIfAborted();
    return sql('SHOW max_slot_wal_keep_size;') === cap;
  }, {tries: 20, delayMs: 100, stable: 1});
  sql(`CREATE EXTENSION pg_walinspect;
    ALTER ROLE fukulow_app SET log_min_duration_statement = 0;`);
}

export function diagnosticError(error: unknown) {
  const stderr = (error as {stderr?: unknown} | null)?.stderr;
  const message = (typeof stderr === 'string' && stderr.trim()) || (error instanceof Error ? error.message : String(error));
  return message.slice(0, 2000) || 'Diagnostic failed';
}

export async function diagnosticSql(container: string, sql: string, signal: AbortSignal, timeoutMs = 10_000) {
  const {stdout} = await exec('docker', ['exec', '-e', `PGOPTIONS=-c statement_timeout=${timeoutMs} -c temp_file_limit=1GB`,
    container, ...psql, '-c', sql], {signal, timeout: timeoutMs + 2000});
  return stdout.trim();
}

async function withSlot<T>(container: string, signal: AbortSignal, work: () => Promise<T>) {
  signal.throwIfAborted();
  // Keep stdin open after -c so the slot survives exactly as long as this psql session.
  const child = spawn('docker', ['exec', '-i', '-e', 'PGOPTIONS=-c statement_timeout=10000 -c idle_session_timeout=300000',
    container, ...psql, '-c', `SELECT lsn FROM pg_create_physical_replication_slot('${slot}', true, true)`, '-f', '-']);
  const lines = createInterface({input: child.stdout});
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr = (stderr + chunk).slice(-2000); });
  child.on('error', error => { stderr = error.message; });
  child.stdin.on('error', () => child.kill());
  const closed = new Promise<number | null>(resolve => child.once('close', resolve));
  const end = () => { child.stdin.end(); };
  signal.addEventListener('abort', end, {once: true});
  const startup = setTimeout(() => child.kill('SIGKILL'), 12_000);
  let completed = false;
  try {
    const {done, value} = await lines[Symbol.asyncIterator]().next();
    clearTimeout(startup);
    signal.throwIfAborted();
    if (typeof value !== 'string' || !/^[0-9A-F]+\/[0-9A-F]+$/.test(value)) {
      if (done) await closed;
      throw new Error(stderr.trim() || 'PostgreSQL did not reserve WAL for the diagnostic slot');
    }
    const result = await work();
    completed = true;
    return result;
  } finally {
    clearTimeout(startup);
    signal.removeEventListener('abort', end);
    lines.close();
    end();
    const deadline = setTimeout(() => child.kill('SIGKILL'), 5000);
    const code = await closed;
    clearTimeout(deadline);
    if (completed && code !== 0) throw new Error(stderr.trim() || 'Diagnostic slot session did not exit cleanly');
  }
}

export async function withDiagnosticWal<T>(container: string, signal: AbortSignal,
  work: (armSignal: AbortSignal, check: () => Promise<void>) => Promise<T>) {
  const {stdout} = await exec('docker', ['exec', container, 'sh', '-ec', 'df -Pk "$PGDATA/pg_wal"'], {signal, timeout: 10_000});
  const free = freeBytes(stdout);
  if (free < requiredFreeGiB * GiB)
    throw new Error(`Diagnostic WAL requires ${requiredFreeGiB} GiB free on the database filesystem; ${(free / GiB).toFixed(1)} GiB available`);

  return withSlot(container, signal, async () => {
    const stop = new AbortController();
    const armSignal = AbortSignal.any([signal, stop.signal]);
    const check = async () => {
      const state = await diagnosticSql(container, `SELECT pg_wal_lsn_diff(pg_current_wal_insert_lsn(), restart_lsn), wal_status
        FROM pg_replication_slots WHERE slot_name = '${slot}'`, armSignal);
      const [bytes, status] = state.split('|');
      if (Number(bytes) > walLimitGiB * GiB)
        throw new Error(`Diagnostic slot exceeded its ${walLimitGiB} GiB WAL budget (${bytes} bytes)`);
      if (!/^\d+$/.test(bytes) || (status !== 'reserved' && status !== 'extended'))
        throw new Error(`Diagnostic slot no longer reserves WAL (${status || 'slot missing'})`);
    };
    await check();
    const monitor = (async () => {
      try {
        while (!armSignal.aborted) {
          await delay(1000, undefined, {signal: armSignal});
          await check();
        }
      } catch (error) {
        if (!armSignal.aborted) stop.abort(error);
      }
    })();
    try {
      const result = await work(armSignal, check);
      armSignal.throwIfAborted();
      return result;
    } catch (error) {
      armSignal.throwIfAborted();
      throw error;
    } finally {
      stop.abort();
      await monitor;
    }
  });
}
