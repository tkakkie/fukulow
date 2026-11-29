import { execFile } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { promisify } from 'node:util';
import type { Stack } from '../slice5/stack.ts';
import { statementGroupSql } from './diagnostic-evidence.ts';
import { channelListCountsDelta, parsePostgresSample, parseTableSample, redactPostgresLog,
  type PostgresSample } from './diagnostic-postgres-evidence.ts';

const exec = promisify(execFile);
export const postgresSampleSeconds = 5;
const epochMs = (name: string) => `extract(epoch FROM ${name}) * 1000`;
const atMs = epochMs('statement_timestamp()');

const postgresSampleSql = `SELECT json_build_object('at', ${atMs}, 'resetMs', ${epochMs('stats_reset')}, 'dealloc', dealloc,
  'activity', COALESCE((SELECT json_agg(a) FROM (
    SELECT backend_type AS backend, state, wait_event_type AS type, wait_event AS event, query_id::text AS id, count(*) AS n
    FROM pg_stat_activity GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5
  ) a), '[]'),
  'counts', COALESCE((SELECT json_agg(json_build_object('id', queryid::text, 'sinceMs', ${epochMs('stats_since')},
    'calls', calls, 'execMs', total_exec_time) ORDER BY queryid)
    FROM pg_stat_statements WHERE toplevel AND userid = 'fukulow_app'::regrole
      AND dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
      AND (${statementGroupSql()}) = 'channel_list_counts'
  ), '[]'))
FROM pg_stat_statements_info`;

const tableSampleSql = `SELECT json_build_object('at', ${atMs}, 'logAutovacuumMinDurationMs',
  (SELECT setting::int FROM pg_settings WHERE name = 'log_autovacuum_min_duration'),
  'tables', COALESCE(json_agg(json_build_object('schema', schemaname, 'table', relname, 'inserted', n_tup_ins,
    'updated', n_tup_upd, 'hotUpdated', n_tup_hot_upd, 'deleted', n_tup_del, 'live', n_live_tup, 'dead', n_dead_tup,
    'autovacuumCount', autovacuum_count, 'autoanalyzeCount', autoanalyze_count,
    'lastAutovacuumMs', ${epochMs('last_autovacuum')}, 'lastAutoanalyzeMs', ${epochMs('last_autoanalyze')})
    ORDER BY schemaname, relname), '[]'))
FROM pg_stat_user_tables`;

export async function capturePostgresArm(stack: Stack, committedSql: string, logPath: string) {
  const failures: string[] = [];
  const read = async <T>(label: string, sql: string, parse: (raw: string) => T) => {
    try {
      const { stdout } = await exec('docker', ['exec', stack.db, 'psql', '-XAtq', '-v', 'ON_ERROR_STOP=1',
        '-U', 'fukulow', '-d', 'fukulow', '-c', sql], { timeout: 5000 });
      return parse(stdout);
    } catch {
      failures.push(label);
      return null;
    }
  };
  const since = new Date().toISOString();
  const before = await read('pg_stat_user_tables before', tableSampleSql, parseTableSample);
  const readSample = () => read('pg_stat_activity / pg_stat_statements', postgresSampleSql, parsePostgresSample);
  const samples: (PostgresSample | null)[] = [await readSample()];
  let pending: Promise<void> | undefined, skippedTicks = 0;
  const timer = setInterval(() => {
    const index = samples.push(null) - 1;
    if (pending) {
      skippedTicks++;
      return;
    }
    pending = readSample().then(sample => { samples[index] = sample; }).finally(() => { pending = undefined; });
  }, postgresSampleSeconds * 1000);
  const pause = () => clearInterval(timer);
  return { pause, async finish() {
    pause();
    await pending;
    const logs = async () => {
      try {
        const { stdout, stderr } = await exec('docker', ['logs', '--timestamps', '--since', since, stack.db],
          { timeout: 5000, maxBuffer: 8 * 1024 * 1024 });
        const { lines, vacuumEvents, redactedLines } = redactPostgresLog(`${stdout}\n${stderr}`);
        await writeFile(logPath, lines.length ? lines.join('\n') + '\n' : '', { mode: 0o600 });
        return { file: basename(logPath), since, vacuumEvents, redactedLines };
      } catch {
        failures.push('PostgreSQL container log');
        return null;
      }
    };
    const [after, last, committed, log] = await Promise.all([
      read('pg_stat_user_tables after', tableSampleSql, parseTableSample),
      readSample(),
      read('committed Messages', committedSql, parseCommittedMessages),
      logs(),
    ]);
    samples.push(last);
    const countsDeltas = samples.slice(1).map((sample, i) => {
      const prior = samples[i];
      return prior && sample ? channelListCountsDelta(prior, sample) : null;
    });
    return { before, after, committed, log, sampleSeconds: postgresSampleSeconds, samples, countsDeltas, skippedTicks, failures };
  } };
}

export function parseCommittedMessages(raw: string) {
  const { at, count } = JSON.parse(raw);
  if (!Number.isFinite(at) || at < 0 || !Number.isSafeInteger(count) || count < 0)
    throw new Error('Invalid committed Message count');
  return { at, count } as { at: number; count: number };
}
