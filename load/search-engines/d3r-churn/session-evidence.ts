import { AsyncLocalStorage } from 'node:async_hooks';

const cancellations = {
  statement_timeout: ['57014', 'canceling statement due to statement timeout'],
  lock_timeout: ['55P03', 'canceling statement due to lock timeout'],
  idle_in_transaction_timeout: ['25P03', 'terminating connection due to idle-in-transaction timeout'],
  transaction_timeout: ['25P04', 'terminating connection due to transaction timeout'],
  user_request: ['57014', 'canceling statement due to user request'],
} as const;
type Reason = keyof typeof cancellations | 'other_57014' | 'other' | 'timer_fired' | 'exit_code';
type Failure = {reason: Reason; sqlstate?: string; exitCode?: number | null};

export function cancellation(stderr: string, exitCode: number | null, timedOut: boolean): Failure {
  if (timedOut) return {reason: 'timer_fired'};
  const match = stderr.match(/^(?:psql:<stdin>:\d+: )?(?:ERROR|FATAL|PANIC):[ \t]+([0-9A-Z]{5}):[ \t]+([^\r\n]*)\r?$/m);
  if (!match) return {reason: 'exit_code', exitCode};
  const [, sqlstate, primary] = match;
  for (const reason of Object.keys(cancellations) as (keyof typeof cancellations)[]) {
    const [state, message] = cancellations[reason];
    if (state === sqlstate && message === primary) return {reason, sqlstate};
  }
  return {reason: sqlstate === '57014' ? 'other_57014' : 'other', sqlstate};
}

type Group = {stage: string; startedMonoMs: number; endedMonoMs: number; elapsedMs: number; failure?: Failure};
export type SessionEvidence = {
  snapshots: Group[]; other: Group[]; failures: Group[]; omitted: number;
};
export const sessionEvidence = new AsyncLocalStorage<SessionEvidence>();

export function recordGroup(stage: string, startedMonoMs: number, failure?: Failure) {
  const endedMonoMs = performance.now();
  const group = {stage, startedMonoMs, endedMonoMs, elapsedMs: endedMonoMs - startedMonoMs, failure};
  const evidence = sessionEvidence.getStore();
  if (!evidence) return group;
  const snapshot = stage.includes(' snapshot:');
  const records = failure ? evidence.failures : snapshot ? evidence.snapshots : evidence.other;
  const limit = failure ? 64 : snapshot ? 2048 : 4096;
  if (records.length < limit) records.push(group);
  else evidence.omitted++;
  return group;
}
