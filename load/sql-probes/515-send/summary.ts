import { nearestRankIndex } from '../../harness-core/nearest-rank.ts';
import type { Statement } from '../../diag-621/validity.ts';
import type { Attempt } from './client.ts';
import type { ProbeArm } from './config.ts';
import type { Commit, MessagePlan } from './database.ts';

const sharedPhases = ['preflight', 'channel_wait', 'global_wait', 'channel_slot_hold', 'writer_slot_hold',
  'advisory_lock_wait', 'message_insert', 'commit'] as const;
const candidatePhases = ['generation_check', 'd3r_index'] as const;
const sqlPhases = ['preparation', 'term_insert'] as const;
const rustPhases = ['preparation_wait', 'normalization', 'gram_dedup'] as const;
type Phase = typeof sharedPhases[number] | typeof candidatePhases[number] | typeof sqlPhases[number] | typeof rustPhases[number];
type Interval = [phase: Phase, offsetNs: number, elapsedNs: number];
export type Trace = { key: string; ok: boolean; phases: Interval[]; timestamp?: string };

export function tracesFromLogs(log: string, withTimestamp = false): Trace[] {
  return log.split('\n').filter(line => line.includes('"event":"DIAGNOSTIC_515_SEND"')).map(line => {
    const { fields, timestamp } = JSON.parse(line.slice(line.indexOf('{')));
    return { key: fields.client_message_id, ok: fields.worker_ok, phases: JSON.parse(fields.phases), ...(withTimestamp && { timestamp }) };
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

export function phaseDistributions(arm: ProbeArm, verified: Commit[], traces: Trace[]) {
  const names: Phase[] = [...sharedPhases];
  if (arm === 'A') names.push(...candidatePhases);
  if (arm === 'S' || arm === 'R') names.push(...sqlPhases);
  if (arm === 'R') names.push(...rustPhases);
  const used = new Set(verified.map(row => row.key));
  const matching = traces.filter(row => used.has(row.key));
  const times: Record<string, number[]> = Object.fromEntries([...names, 'lock_to_commit'].map(name => [name, []]));
  for (const trace of matching) {
    if (!used.delete(trace.key) || trace.ok !== true || trace.phases.length !== names.length)
      throw new Error(`Missing, duplicated or unsuccessful send trace for ${trace.key}`);
    const byName = new Map(trace.phases.map(interval => [interval[0], interval]));
    for (const name of names) {
      const interval = byName.get(name);
      if (!interval || ((arm === 'S' || arm === 'R') && interval.length !== 3) ||
        !interval.slice(1).every(n => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0))
        throw new Error(`Malformed send phase ${name} for ${trace.key}`);
      times[name].push(interval[2] / 1e6);
    }
    const [, lockAt, lockDuration] = byName.get('advisory_lock_wait')!;
    const [, commitAt, commitDuration] = byName.get('commit')!;
    if (commitAt < lockAt + lockDuration) throw new Error('COMMIT started before advisory lock acquisition');
    if (arm === 'S' || arm === 'R') verifyPreparationOrder(arm, byName, trace.key);
    times.lock_to_commit.push((commitAt + commitDuration - lockAt - lockDuration) / 1e6);
  }
  if (used.size) throw new Error(`Send traces missing for ${used.size} verified commits`);
  return Object.fromEntries(Object.entries(times).map(([name, values]) => [name, distribution(values)]));
}

function verifyPreparationOrder(arm: 'S' | 'R', phases: Map<Phase, Interval>, key: string) {
  const start = (phase: Phase) => phases.get(phase)![1];
  const end = (phase: Phase) => start(phase) + phases.get(phase)![2];
  const before = (left: Phase, right: Phase) => end(left) <= start(right);
  const inside = (phase: Phase, span: Phase) => start(span) <= start(phase) && end(phase) <= end(span);
  const placement = arm === 'S' ? inside('preparation', 'writer_slot_hold') && before('preparation', 'advisory_lock_wait') :
    before('channel_wait', 'preparation_wait') && end('preparation_wait') === start('preparation') &&
    inside('preparation', 'channel_slot_hold') && before('preparation', 'global_wait') &&
    inside('normalization', 'preparation') && inside('gram_dedup', 'preparation') && before('normalization', 'gram_dedup');
  if (!placement || end('channel_wait') !== start('channel_slot_hold') ||
    end('global_wait') !== start('writer_slot_hold') ||
    !inside('global_wait', 'channel_slot_hold') || !inside('writer_slot_hold', 'channel_slot_hold') ||
    !inside('advisory_lock_wait', 'writer_slot_hold') || !inside('commit', 'writer_slot_hold') ||
    !before('advisory_lock_wait', 'message_insert') || !before('message_insert', 'term_insert') ||
    !before('term_insert', 'commit'))
    throw new Error(`Send phase outside its expected permit or lock boundary for ${key}`);
}

export function termSummary(arm: ProbeArm, rows: Commit[]) {
  if (rows.some(r => !Number.isSafeInteger(r.termRows) || (arm === 'B' ? r.termRows !== 0 : r.termRows <= 0)))
    throw new Error('Committed term counts differ from the arm schema');
  const values = rows.map(r => r.termRows);
  return { total: values.reduce((sum, value) => sum + value, 0), perCommit: distribution(values) };
}

export function statementSummary(arm: ProbeArm, rows: Statement[], commits: number) {
  const paired = arm === 'S' || arm === 'R';
  const statements = rows.map(row => {
    const query = row.query.trim().replace(/\s+/g, ' ').toLowerCase();
    // #620 A fuses Create storage into messages; the former channel_log CTE is absent.
    const family = !row.toplevel ? 'nested' :
      /^insert into (?:public\.)?messages\b.*on conflict.*do nothing returning/.test(query) ? 'message_insert' :
      /^insert into (?:public\.)?message_search_terms\b.*fukulow_search_terms\(/.test(query) ? 'd3r_index' :
      paired && /^insert into (?:public\.)?message_search_terms\b/.test(query) && /\bfrom unnest\(/.test(query) ? 'term_insert' :
      paired && /^select array\s*\(\s*select (?:public\.)?fukulow_search_terms\(/.test(query) ? 'sql_extraction' :
      /\binsert into (?:public\.)?channel_log\b/.test(query) ? 'create_log' :
      /^commit\b/.test(query) ? 'commit' : 'other';
    return { ...row, family, meanExecMs: row.total_exec_time / row.calls, execMsPerCommit: row.total_exec_time / commits,
      walBytesPerCommit: Number(row.wal_bytes) / commits };
  });
  const calls = (family: string) => statements.filter(s => s.family === family).reduce((sum, s) => sum + s.calls, 0);
  if (calls('message_insert') !== commits || calls('d3r_index') !== (arm === 'A' ? commits : 0) ||
    (paired && (calls('term_insert') !== commits || calls('sql_extraction') !== (arm === 'S' ? commits : 0))) ||
    calls('create_log') !== 0 || calls('commit') < commits)
    throw new Error('Statement call counts differ from the pinned send path');
  return statements.sort((a, b) => b.total_exec_time - a.total_exec_time);
}

export function triggerSummary(plans: MessagePlan[]) {
  const timings = (name: string) => plans.flatMap(({ plan }) => (plan.Triggers ?? [])
    .filter(trigger => trigger['Trigger Name'] === name && trigger.Calls > 0)
    .map(trigger => trigger.Time / trigger.Calls));
  return { insertExecutorMs: distribution(plans.map(plan => plan.messageMs)),
    messagesCreatedMs: distribution(timings('messages_created')),
    messagesCountsInsertedMs: distribution(timings('messages_counts_inserted')) };
}
