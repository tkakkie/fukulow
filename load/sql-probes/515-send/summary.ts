import { nearestRankIndex } from '../../harness-core/nearest-rank.ts';
import type { Statement } from '../../diag-621/validity.ts';
import type { Attempt } from './client.ts';
import { p1Bodies, type Arm, type Body } from './config.ts';
import type { Commit, MessagePlan } from './database.ts';

const sharedPhases = ['preflight', 'channel_wait', 'global_wait', 'channel_slot_hold', 'writer_slot_hold',
  'advisory_lock_wait', 'message_insert', 'commit'] as const;
const candidatePhases = ['generation_check', 'd3r_index'] as const;
type Phase = typeof sharedPhases[number] | typeof candidatePhases[number] | 'd3r_extract';
type Interval = [phase: Phase, offsetNs: number, elapsedNs: number];
export type Trace = { key: string; ok: boolean; phases: Interval[] };

export function tracesFromLogs(log: string): Trace[] {
  return log.split('\n').filter(line => line.includes('"event":"DIAGNOSTIC_515_SEND"')).map(line => {
    const { fields } = JSON.parse(line.slice(line.indexOf('{')));
    return { key: fields.client_message_id, ok: fields.worker_ok, phases: JSON.parse(fields.phases) };
  });
}

export function distribution(values: number[]) {
  if (values.some(value => !Number.isFinite(value) || value < 0)) throw new Error('Invalid distribution sample');
  const sorted = values.toSorted((a, b) => a - b);
  const at = (fraction: number) => sorted[nearestRankIndex(sorted.length, fraction) ?? -1] ?? null;
  return { samples: sorted.length, mean: sorted.length ? sorted.reduce((sum, n) => sum + n, 0) / sorted.length : null,
    p50: at(0.5), p95: at(0.95), p99: at(0.99), max: sorted.at(-1) ?? null };
}

export function verifyCommits(attempts: Attempt[], rows: Commit[], startSeq: number) {
  const byKey = new Map(attempts.map(a => [a.key, a.id]));
  if (byKey.size !== attempts.length || byKey.size !== rows.length || !rows.length)
    throw new Error('Attempt and committed Message counts differ');
  for (const [i, row] of rows.entries()) {
    if (!byKey.has(row.key) || !row.id || byKey.get(row.key) !== row.id ||
      row.seq !== startSeq + i + 1 || !Number.isSafeInteger(row.termRows) || row.termRows < 0)
      throw new Error('Committed Message key, id, sequence or term row count differs');
    byKey.delete(row.key);
  }
}

export function walPerCommit(lsnBytes: number, verifiedCommits: number) {
  if (!Number.isSafeInteger(lsnBytes) || lsnBytes <= 0 || !Number.isSafeInteger(verifiedCommits) || verifiedCommits <= 0)
    throw new Error('Run WAL or verified commit count is unavailable');
  return lsnBytes / verifiedCommits;
}

export function phaseDistributions(arm: Arm, verified: Commit[], traces: Trace[]) {
  const names: Phase[] = [...sharedPhases];
  if (arm !== 'B') names.push(...candidatePhases);
  if (arm === 'A1266') names.push('d3r_extract');
  const used = new Set(verified.map(row => row.key));
  const matching = traces.filter(row => used.has(row.key));
  const times: Record<string, number[]> = Object.fromEntries([...names, 'lock_to_commit'].map(name => [name, []]));
  for (const trace of matching) {
    if (!used.delete(trace.key) || trace.ok !== true || trace.phases.length !== names.length)
      throw new Error(`Missing, duplicated or unsuccessful send trace for ${trace.key}`);
    const byName = new Map(trace.phases.map(interval => [interval[0], interval]));
    for (const name of names) {
      const interval = byName.get(name);
      if (!interval || !interval.slice(1).every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))
        throw new Error(`Malformed send phase ${name} for ${trace.key}`);
      times[name].push(interval[2] / 1e6);
    }
    const [, lockAt, lockDuration] = byName.get('advisory_lock_wait')!;
    const [, commitAt, commitDuration] = byName.get('commit')!;
    if (commitAt < lockAt + lockDuration) throw new Error('COMMIT started before advisory lock acquisition');
    if (arm === 'A1266') {
      const [, extractAt, extractDuration] = byName.get('d3r_extract')!;
      const [, indexAt, indexDuration] = byName.get('d3r_index')!;
      if (extractAt + extractDuration > lockAt || indexAt < lockAt + lockDuration || indexAt + indexDuration > commitAt)
        throw new Error(`Search phase outside its expected lock boundary for ${trace.key}`);
    }
    times.lock_to_commit.push((commitAt + commitDuration - lockAt - lockDuration) / 1e6);
  }
  if (used.size) throw new Error(`Send traces missing for ${used.size} verified commits`);
  return Object.fromEntries(Object.entries(times).map(([name, values]) => [name, distribution(values)]));
}

export function termSummary(arm: Arm, rows: Commit[]) {
  if (rows.some(r => !Number.isSafeInteger(r.termRows) || (arm === 'B' ? r.termRows !== 0 : r.termRows <= 0)))
    throw new Error('Committed term counts differ from the arm schema');
  const values = rows.map(r => r.termRows);
  return { total: values.reduce((sum, value) => sum + value, 0), perCommit: distribution(values) };
}

export function statementSummary(arm: Arm, rows: Statement[], commits: number) {
  const indexQuery = arm === 'A1266' ? /\bfrom unnest\(/ : /fukulow_search_terms\(/;
  const statements = rows.map(row => {
    const query = row.query.trim().replace(/\s+/g, ' ').toLowerCase();
    // #620 A fuses Create storage into messages; the former channel_log CTE is absent.
    const family = !row.toplevel ? 'nested' :
      /^insert into (?:public\.)?messages\b.*on conflict.*do nothing returning/.test(query) ? 'message_insert' :
      /^insert into (?:public\.)?message_search_terms\b/.test(query) && indexQuery.test(query) ? 'd3r_index' :
      /^select array\s*\(\s*select (?:public\.)?fukulow_search_terms\(/.test(query) ? 'd3r_extract' :
      /\binsert into (?:public\.)?channel_log\b/.test(query) ? 'create_log' :
      /^commit\b/.test(query) ? 'commit' : 'other';
    return { ...row, family, meanExecMs: row.total_exec_time / row.calls, execMsPerCommit: row.total_exec_time / commits,
      walBytesPerCommit: Number(row.wal_bytes) / commits };
  });
  const calls = (family: string) => statements.filter(s => s.family === family).reduce((sum, s) => sum + s.calls, 0);
  if (calls('message_insert') !== commits || calls('d3r_index') !== (arm === 'B' ? 0 : commits) ||
    calls('d3r_extract') !== (arm === 'A1266' ? commits : 0) ||
    calls('create_log') !== 0 || calls('commit') < commits)
    throw new Error('Statement call counts differ from the pinned send path');
  return statements.sort((a, b) => b.total_exec_time - a.total_exec_time);
}

type WindowSummary = {
  arm: Arm;
  body: Body;
  actualRate: number;
  verifiedCommits: number;
  httpMs: ReturnType<typeof distribution>;
  appPhasesMs: ReturnType<typeof phaseDistributions>;
  terms: ReturnType<typeof termSummary>;
  runWal: { lsnBytesPerVerifiedCommit: number };
};

function p1Metrics(window: WindowSummary) {
  const { httpMs, appPhasesMs } = window;
  return {
    httpMs: { p50: httpMs.p50, p95: httpMs.p95, p99: httpMs.p99 },
    writerSlotHoldMs: { p50: appPhasesMs.lock_to_commit.p50, p95: appPhasesMs.lock_to_commit.p95 },
    d3rExtractMsP50: appPhasesMs.d3r_extract?.p50 ?? null,
    d3rIndexMsP50: appPhasesMs.d3r_index?.p50 ?? null,
    verifiedSendsPerSecond: window.actualRate,
    termsPerCommit: window.terms.perCommit.mean,
    walBytesPerCommit: window.runWal.lsnBytesPerVerifiedCommit,
  };
}

export function p1Comparison(windows: WindowSummary[]) {
  const byBody = p1Bodies.map(body => {
    const get = (arm: Arm) => {
      const window = windows.find(window => window.arm === arm && window.body === body);
      if (!window) throw new Error(`Missing P1 summary for ${body}-${arm}`);
      return window;
    };
    const B = get('B'), A = get('A'), A1266 = get('A1266');
    // If the total equals the maximum times the commit count, every commit has that maximum.
    const expected = A.terms.perCommit.max;
    if (expected === null || A.terms.total !== expected * A.verifiedCommits ||
      A1266.terms.perCommit.max !== expected || A1266.terms.total !== expected * A1266.verifiedCommits)
      throw new Error(`P1 term rows per commit differ between A and A1266 for ${body}`);
    const metrics = { B: p1Metrics(B), A: p1Metrics(A), A1266: p1Metrics(A1266) };
    const ratio = (numerator: number | null, denominator: number | null) =>
      numerator !== null && denominator !== null && denominator > 0 ? numerator / denominator : null;
    const compare = (baseline: ReturnType<typeof p1Metrics>) => ({
      writerSlotHoldMsP50: ratio(metrics.A1266.writerSlotHoldMs.p50, baseline.writerSlotHoldMs.p50),
      httpMsP50: ratio(metrics.A1266.httpMs.p50, baseline.httpMs.p50),
      httpMsP95: ratio(metrics.A1266.httpMs.p95, baseline.httpMs.p95),
      verifiedSendsPerSecond: ratio(metrics.A1266.verifiedSendsPerSecond, baseline.verifiedSendsPerSecond),
    });
    return [body, { arms: metrics, ratios: { A1266OverA: compare(metrics.A), A1266OverB: compare(metrics.B) } }] as const;
  });
  return { bodies: Object.fromEntries(byBody) };
}

export function triggerSummary(plans: MessagePlan[]) {
  const timings = (name: string) => plans.flatMap(({ plan }) => (plan.Triggers ?? [])
    .filter(trigger => trigger['Trigger Name'] === name && trigger.Calls > 0)
    .map(trigger => trigger.Time / trigger.Calls));
  return { insertExecutorMs: distribution(plans.map(plan => plan.messageMs)),
    messagesCreatedMs: distribution(timings('messages_created')),
    messagesCountsInsertedMs: distribution(timings('messages_counts_inserted')) };
}
