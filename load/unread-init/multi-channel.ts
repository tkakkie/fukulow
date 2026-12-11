import { setTimeout as delay } from 'node:timers/promises';
import type { Database, Session } from './database.ts';
import type { CControl } from './c-control.ts';
import type { cProbeTransactions } from './c-limits.ts';
import type { Point } from './model.ts';
import { multiSender, multiWriter, probeChannelsSql, probeLocksSql, seedControls } from './multi-channel-sql.ts';
import { accessChannelCount, channels } from './paired-rules.ts';
import { documents, type Plan } from './plans.ts';
import { observeLocks, lockReviewSql, type LockSample as ReviewSample } from './c-lock-review.ts';
import { timedSender, warmSenderBaseline } from './sender-timing.ts';
import { begin, mutation, revoke, senderStatement } from './sql.ts';
import { captureRuntimeRole, multiSenderRoleKey, type FunctionTracking, type RuntimeRole } from './runtime-role.ts';
import { enableFrontierTracking, frontierSnapshot } from './frontier-evidence.ts';
import type { RecordFailure } from './c-fail-fast.ts';
import { plannerDefaultsSql, requirePlannerDefaults } from './c-plan-review.ts';

interface FixtureChannel { id: string; fixtureIndex: number }
interface ProbeChannel extends FixtureChannel { acquisitionIndex: number | null }
export interface ChannelSender extends ProbeChannel {
  latencyMs: number;
  baselineMs: number;
  addedWaitMs: number;
  observedWait: boolean;
}
interface LockSample { fixtureIndex: number; application: string; granted: boolean }

export function orderProbeChannels(point: Point, sorted: FixtureChannel[]): ProbeChannel[] {
  if (sorted.length !== channels || new Set(sorted.map(c => c.fixtureIndex)).size !== channels
      || sorted.some(c => c.fixtureIndex < 1 || c.fixtureIndex > channels)) throw new Error('invalid probe Channels');
  // The Member reconciliation trigger walks Channels in UUID order in both arms.
  return sorted.map((c, i) => ({ ...c, acquisitionIndex: accessChannelCount(point) === channels ? i + 1
    : c.fixtureIndex === 1 ? 1 : null }));
}

export function timedProbeSender(target: ProbeChannel, statement: string, overlapTransaction?: string) {
  return timedSender(statement, target.acquisitionIndex === null ? begin : overlapTransaction);
}

export async function measureMultiChannel<Evidence>(db: Database, seed: string, point: Point, tracking: FunctionTracking = 'none',
    proof?: { switchState: (clone: string) => unknown;
      before: (writer: Session, observer: Session) => Promise<() => Promise<Evidence>>;
      checkScope?: (clone: string) => unknown; fail?: RecordFailure },
    bounds?: { tx: ReturnType<typeof cProbeTransactions>; control: CControl; rendezvous: number }) {
  const name = tracking === 'pl' ? 'multi_frontier_trial' : 'multi_trial';
  const baselineName = 'multi_baseline';
  db.clone(name, seed);
  try {
    const writerSwitch = proof?.switchState(name);
    if (accessChannelCount(point) === 1) db.sql(seedControls(channels), name);
    const targets = orderProbeChannels(point, JSON.parse(db.sql(probeChannelsSql, name)));
    const statement = ({ fixtureIndex }: FixtureChannel) =>
      senderStatement(`md5('channel-${fixtureIndex}')::uuid`, `sender-probe-${fixtureIndex}`);
    db.clone(baselineName, name);
    const baseline = db.open(baselineName);
    const baselines = new Map<number, number>();
    const roles: Record<string, RuntimeRole> = {};
    let baselineSwitch;
    try {
      baselineSwitch = proof?.switchState(baselineName);
      roles.multiSenderBaseline = await captureRuntimeRole(baseline, 'multiSenderBaseline');
      for (const target of targets) baselines.set(target.fixtureIndex, await warmSenderBaseline(baseline, statement(target)));
    } catch (error) {
      bounds?.control.abort(error);
      throw error;
    } finally {
      bounds?.control.stage('ten-channel-baseline-cleanup');
      await baseline.close();
      db.drop(baselineName);
    }

    bounds?.control.stage('ten-channel-writer-setup');
    if (tracking === 'pl') enableFrontierTracking(db, name);
    const writer = db.open(name);
    const observer = db.open(name, 'postgres');
    const senders = targets.map(target => ({ target, session: db.open(name) }));
    try {
      if (bounds) requirePlannerDefaults(await writer.query(plannerDefaultsSql));
      await Promise.all([writer.query(`SET application_name='${multiWriter}';`),
        ...senders.map(({ session, target }) => session.query(`SET application_name='${multiSender(target.fixtureIndex)}';`))]);
      const [multiWriterRole, ...senderRoles] = await Promise.all([
        captureRuntimeRole(writer, 'multiWriter', tracking),
        ...senders.map(async ({ target, session }) => {
          const key = multiSenderRoleKey(target.fixtureIndex);
          return [key, await captureRuntimeRole(session, key, tracking)] as const;
        }),
      ]);
      Object.assign(roles, { multiWriter: multiWriterRole }, Object.fromEntries(senderRoles));
      const frontierBefore = tracking === 'pl' ? await frontierSnapshot(observer) : undefined;
      const reviewSamples: ReviewSample[] = [];
      const sampleLocks = async () => {
        if (!bounds) return JSON.parse(await observer.query(probeLocksSql(channels))) as LockSample[];
        const [locks, review] = documents(await observer.query(probeLocksSql(channels) + lockReviewSql));
        reviewSamples.push(review as ReviewSample);
        return locks as LockSample[];
      };
      const first = targets.find(c => c.acquisitionIndex === 1);
      if (!first) throw new Error('missing first #135 Channel');
      const accessSql = point.operation === 'regrant' ? `${revoke}\n${mutation(point)}` : mutation(point);
      let failure: unknown;
      const watch = <T>(promise: Promise<T>) => {
        void promise.catch(error => { failure ??= error; });
        return promise;
      };
      const collectUntil = async (collect: (locks: LockSample[]) => boolean, message: string) => {
        const deadline = performance.now() + 10_000;
        do {
          if (failure) throw failure;
          const locks = await sampleLocks();
          if (collect(locks)) {
            bounds?.control.evidence(locks);
            return;
          }
          await delay(2);
        } while (bounds || performance.now() < deadline);
        throw new Error(message);
      };
      const rendezvous = (phase: string, wait: () => Promise<void>) => bounds
        ? bounds.control.within(phase, bounds.rendezvous, { phase }, wait) : wait();
      const finish = await proof?.before(writer, observer);
      const explained = (point.operation === 'regrant' ? [revoke, mutation(point)] : [mutation(point)])
        .map(sql => `EXPLAIN (ANALYZE,BUFFERS,WAL,TIMING OFF,SETTINGS,FORMAT JSON) ${sql.replace(/;$/, '')};`).join('\n');
      const change = () => watch(writer.query(`${bounds?.tx.access ?? begin}\n${bounds ? explained : accessSql + ';'}\n${bounds?.tx.endAccess ? bounds.tx.endAccess + '\n' : ''}${probeLocksSql(channels)}`));
      const firstLock = (locks: LockSample[]) => locks.find(l => l.application === multiWriter && l.fixtureIndex === first.fixtureIndex);
      let releaseLocks: LockSample[] = [];
      let changed: ReturnType<typeof change> | undefined;
      await rendezvous('ten-channel-writer-barrier', async () => {
        changed = change();
        await collectUntil(locks => {
          releaseLocks = locks;
          return firstLock(locks) !== undefined;
        }, 'access change did not reach its first #135 lock');
      });

      let allSendersReachedMs = 0;
      const reached = new Set<number>();
      const waiting = new Set<number>();
      const send = () => watch(Promise.all(senders.map(async ({ target, session }) => {
        const output = documents(await session.query(timedProbeSender(target, statement(target), bounds?.tx.sender)));
        reached.add(target.fixtureIndex);
        return (output.at(-1) as { latency_ms: number }).latency_ms;
      })));
      // Short mutations can finish before the first poll. Keep COMMIT out of
      // that batch so all senders reach #135 or finish before COMMIT. This
      // artificial synchronisation can add wait that differs between arms.
      // The sender gates measure wait under this barrier and do not establish
      // production behaviour.
      let sent: ReturnType<typeof send> | undefined;
      await rendezvous('ten-channel-sender-barrier', async () => {
        const releasedAt = performance.now();
        sent = send();
        await collectUntil(locks => {
          for (const l of locks) if (l.application !== multiWriter) {
            reached.add(l.fixtureIndex);
            if (!l.granted) waiting.add(l.fixtureIndex);
          }
          return reached.size === channels;
        }, 'multi-Channel senders did not reach their #135 locks');
        allSendersReachedMs = performance.now() - releasedAt;
      });
      if (!changed || !sent) throw new Error('missing ten-Channel probe queries');
      bounds?.control.stage('ten-channel-access');
      if (!waiting.has(first.fixtureIndex)) throw new Error('first sender did not overlap the access change');
      const mutationFinished = changed;
      const commit = async () => {
        const output = await mutationFinished;
        await writer.query('COMMIT;');
        return output;
      };
      const output = await (bounds ? observeLocks(observer, reviewSamples, commit) : commit());
      const raw = bounds ? documents(output) : [JSON.parse(output)];
      const acquired = (raw.at(-1) as LockSample[]).filter(l => l.application === multiWriter && l.granted);
      if (targets.some(c => acquired.some(l => l.fixtureIndex === c.fixtureIndex) !== (c.acquisitionIndex !== null))) {
        proof?.fail?.('access change acquired an unexpected set of #135 locks', { acquired, targets, reviewSamples });
        throw new Error('access change acquired an unexpected set of #135 locks');
      }
      const latencies = await sent;
      let frontier;
      if (frontierBefore) {
        await writer.query('SELECT pg_stat_force_next_flush();');
        frontier = { trackFunctions: multiWriterRole.trackFunctions, before: frontierBefore, after: await frontierSnapshot(observer) };
      }
      const samples = targets.map((target, i): ChannelSender => {
        const baselineMs = baselines.get(target.fixtureIndex) ?? NaN;
        const latencyMs = latencies[i];
        if (![baselineMs, latencyMs].every(ms => Number.isFinite(ms) && ms >= 0)) throw new Error('invalid sender timing');
        return { ...target, latencyMs, baselineMs, addedWaitMs: latencyMs - baselineMs,
          observedWait: waiting.has(target.fixtureIndex) };
      });
      const writerEvidence = await finish?.();
      const scope = proof?.checkScope?.(name);
      return { samples, roles, frontier, releaseLocks, acquired, allSendersReachedMs,
        ...(bounds && { scope, reviewSamples, plans: raw.slice(0, -1) as Plan[][] }),
        ...(proof && { writerSwitch, baselineSwitch, writerEvidence, accessSql, senderSql: targets.map(statement) }) };
    } catch (error) {
      bounds?.control.abort(error);
      throw error;
    } finally {
      bounds?.control.stage('ten-channel-cleanup');
      await writer.close();
      await Promise.allSettled([observer.close(), ...senders.map(({ session }) => session.close())]);
    }
  } finally {
    db.drop(name);
  }
}
