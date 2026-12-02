import type { Stack } from '../../slice5/stack.ts';
import { collectLog, logOffset } from './database.ts';

const checkApplication = '515_commit_logging_check';

export function commitLog(log: string, filter: { user?: string; application_name?: string }) {
  const commits: { at: string; pid: number; ms: number }[] = [];
  const lockWaits: { at: string; pid: number; message: string }[] = [];
  for (const line of log.split('\n').filter(Boolean)) {
    const entry = JSON.parse(line);
    if (!Object.entries(filter).every(([key, value]) => entry[key] === value)) continue;
    const match = /^duration: (\d+(?:\.\d+)?) ms\s+(?:statement|execute [^:]+):\s+COMMIT;?\s*$/i.exec(entry.message ?? '');
    if (match) {
      const ms = Number(match[1]);
      commits.push({ at: entry.timestamp, pid: entry.pid, ms });
    } else if (/^process \d+ (?:still waiting for|acquired) .+ after [\d.]+ ms\b/.test(entry.message ?? '')) {
      lockWaits.push({ at: entry.timestamp, pid: entry.pid, message: entry.message });
    }
  }
  return { commits, lockWaits };
}

export function verifyCommitLog(log: string, stats: { pid: number; fsyncs: number; fsyncMs: number; sleepMs: number }) {
  const rows = commitLog(log, { application_name: checkApplication }).commits.filter(row => row.pid === stats.pid);
  // PostgreSQL prints durations to microsecond precision. The deferred trigger runs before WAL sync.
  if (rows.length !== 1 || !(stats.fsyncs > 0) || !(stats.fsyncMs > 0) || !(stats.sleepMs >= 9) ||
    rows[0].ms < stats.sleepMs + stats.fsyncMs - 0.001 || rows[0].ms < 2)
    throw new Error('P2 rehearsal COMMIT logging check failed: expected a duration covering the deferred trigger and a timed WAL fsync');
  return { ...stats, loggedCommit: rows[0] };
}

export async function checkCommitLogging(stack: Stack) {
  stack.sql(`CREATE TABLE probe_515_commit_check (value int);
    CREATE FUNCTION probe_515_commit_delay() RETURNS trigger LANGUAGE plpgsql AS $$
      DECLARE started timestamptz := clock_timestamp();
      BEGIN
        PERFORM pg_sleep(0.010);
        PERFORM set_config('probe.commit_sleep_ms', (1000 * extract(epoch FROM clock_timestamp() - started))::text, false);
        RETURN NEW;
      END $$;
    CREATE CONSTRAINT TRIGGER probe_515_delay AFTER INSERT ON probe_515_commit_check
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION probe_515_commit_delay();`);
  try {
    const start = logOffset(stack);
    // Suppress command tags from the separate simple-protocol statements.
    const stats = JSON.parse(stack.sql(`\\set QUIET on
      SET application_name = '${checkApplication}';
      SET synchronous_commit = on;
      BEGIN;
      INSERT INTO probe_515_commit_check VALUES (1);
      COMMIT;
      DO $$ BEGIN PERFORM pg_stat_force_next_flush(); END $$;
      SELECT json_build_object('pid',pg_backend_pid(),'fsyncs',fsyncs,'fsyncMs',fsync_time,
        'sleepMs',current_setting('probe.commit_sleep_ms')::double precision)
      FROM pg_stat_get_backend_io(pg_backend_pid()) WHERE object='wal' AND context='normal';`));
    return verifyCommitLog(await collectLog(stack, start), stats);
  } finally {
    stack.sql('DROP TABLE probe_515_commit_check; DROP FUNCTION probe_515_commit_delay();');
  }
}
