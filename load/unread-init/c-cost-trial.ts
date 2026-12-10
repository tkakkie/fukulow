import type { CPoint } from './c-fixture.ts';
import type { Arm } from './c-gates.ts';
import { seedPlanFixture, withPlanFixture } from './c-plan-trial.ts';
import { collectReadTrial, type CReadSql } from './c-reads.ts';
import { Session, type Database } from './database.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { accessMutation, beginWithTimeout, member, org, sender } from './sql.ts';

interface Clock {
  now(): number;
  schedule(ms: number, expire: () => void): () => void;
}

const wallClock: Clock = {
  now: () => performance.now(),
  schedule(ms, expire) {
    const timer = setTimeout(expire, ms);
    return () => clearTimeout(timer);
  },
};

interface CostMetrics {
  outcome: 'completed' | 'cap-reached';
  elapsedMs: number;
  cappedDuring: 'fixture-seed' | 'access-setup' | 'access-mutation' | 'oracle' | null;
  fixtureSeedMs: number | null;
  accessMutationMs: number | null;
  topicReadPositionsAfter: number | null;
  topicReadPositionsWritten: number | null;
}

export interface CostTrial {
  metrics: CostMetrics;
  oracle?: Record<string, unknown>;
}

function topicRowCounts(point: CPoint) {
  // Count the mutation's cohort separately from the owner and any legacy rows.
  // Regrant replaces rows, so the net change in total rows can be zero.
  const affected = point.operation === 'public'
    ? `member_id IN (SELECT md5('member-'||i)::uuid FROM generate_series(1,${point.members}) AS i)`
    : `member_id=${member}`;
  return `SELECT json_build_object('after',count(*),'written',count(*) FILTER (WHERE ${affected}))
FROM topic_read_positions WHERE organization_id=${org};`;
}

type CostSession = Pick<Session, 'query' | 'close'>;

export async function costTrial(db: Pick<Database, 'name' | 'clone' | 'drop' | 'cancel'>,
    point: CPoint, seed: string, arm: Arm, sql: CReadSql, capSeconds: number, topicFile: (stage: string) => string,
    clock: Clock = wallClock,
    open: (container: string, name: string, user: string, signal: AbortSignal) => CostSession =
      (container, name, user, signal) => new Session(container, name, user, signal)): Promise<CostTrial> {
  return withPlanFixture(db, async name => {
    const started = clock.now();
    const controller = new AbortController();
    const { signal } = controller;
    const transaction = beginWithTimeout(null);
    const metrics: CostMetrics = {
      outcome: 'completed', elapsedMs: 0, cappedDuring: null, fixtureSeedMs: null, accessMutationMs: null,
      topicReadPositionsAfter: null, topicReadPositionsWritten: null,
    };
    let phase: NonNullable<CostMetrics['cappedDuring']> = 'fixture-seed';
    let phaseStarted = started;
    let cancelError: Error | undefined;
    const stop = clock.schedule(capSeconds * 1000, () => {
      metrics.outcome = 'cap-reached';
      const expired = clock.now();
      metrics.elapsedMs = expired - started;
      metrics.cappedDuring = phase;
      if (phase === 'fixture-seed') metrics.fixtureSeedMs = expired - phaseStarted;
      if (phase === 'access-mutation') metrics.accessMutationMs = expired - phaseStarted;
      try { db.cancel(name); } catch (cause) {
        cancelError = new Error('could not cancel the cost arm backends', { cause });
      }
      controller.abort(new Error('cost arm reached its wall-clock cap'));
    });
    const sessions: CostSession[] = [];
    const session = (user: string) => {
      const connection = open(db.name, name, user, signal);
      sessions.push(connection);
      return connection;
    };
    try {
      const owner = session('postgres');
      await seedPlanFixture(sql => owner.query(sql), seed, arm === 'c');
      metrics.fixtureSeedMs = clock.now() - phaseStarted;
      phase = 'access-setup';
      const writer = session('fukulow_app');
      await captureRuntimeRole(writer, 'costWriter');
      phase = 'access-mutation';
      phaseStarted = clock.now();
      await writer.query(`${transaction}${accessMutation(point)}; COMMIT;`);
      metrics.accessMutationMs = clock.now() - phaseStarted;
      phase = 'oracle';
      const counts = JSON.parse(await writer.query(`${transaction}${topicRowCounts(point)} COMMIT;`));
      metrics.topicReadPositionsAfter = counts.after;
      metrics.topicReadPositionsWritten = counts.written;
      await writer.query(`${transaction}${sender} COMMIT;`);
      const reader = session('fukulow_app');
      const { oracle } = await collectReadTrial({ sql: sql => owner.query(sql) }, name, writer, reader,
        point, sql, topicFile, undefined, transaction);
      const elapsedMs = clock.now() - started;
      signal.throwIfAborted();
      metrics.elapsedMs = elapsedMs;
      return { metrics, oracle };
    } catch (error) {
      if (!signal.aborted) throw error;
      if (cancelError) throw cancelError;
      return { metrics };
    } finally {
      stop();
      await Promise.allSettled(sessions.map(connection => connection.close()));
    }
  });
}
