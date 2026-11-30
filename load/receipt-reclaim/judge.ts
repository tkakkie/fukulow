import { completionSeconds, liveCommitLimitMs, marginUs, reachSeconds, sampleLimitMs, type Cell } from './cells.ts';

export type Backlog = { rows: number; oldestUs: number };
export type Values = { organizations: Record<string, Backlog>; total: Backlog };
export type Sample = { raw: Values; aligned: Values; elapsedMs: number; eventToQueryMs?: number; cutoffUs: number };
export type Boundary = { atUs: number; sample: Sample | null; warnings: string[] };
export type Poll = { second: number; elapsedMs: number; rows: number | null };
export type Verdict = 'PASS' | 'FAIL' | 'INVALID';

const samplePresent = (sample: Sample | null): sample is Sample => sample !== null && sample.elapsedMs < sampleLimitMs;

export function sweep(previous: Boundary, end: Pick<Boundary, 'atUs' | 'warnings'>, organizations: number) {
  const spacingSeconds = (end.atUs - previous.atUs) / 1_000_000;
  const ceiling = Math.ceil(organizations / 32);
  return {
    spacingSeconds,
    early: spacingSeconds < Math.floor(organizations / 32) - 1,
    extraSeconds: !end.warnings.length && spacingSeconds > ceiling + 1 ? spacingSeconds - ceiling : 0,
    eligible: samplePresent(previous.sample) && end.warnings.length === 0,
  };
}

export const cutoff = (atUs: number, lastCompleteUs: number | undefined) =>
  lastCompleteUs === undefined ? atUs : lastCompleteUs - marginUs;

const grew = (current: Backlog, previous: Backlog) =>
  current.rows > previous.rows || current.oldestUs > previous.oldestUs;

type LoadChecks = {
  seedLate?: boolean;
  live?: { lateBatches: number; scheduledRows: number; committedRows: number } | null;
};

export function judge(cell: Cell, boundaries: readonly Boundary[], polls: readonly Poll[], seedMatches: boolean,
  { seedLate, live }: LoadChecks = {}) {
  const invalid: string[] = [];
  const failures: string[] = [];
  const sweeps = [];
  let incomplete = 0;
  let initialRun = 0;
  let lastComplete: Boundary | undefined;
  if (!seedMatches) invalid.push('Seed checksum mismatch');
  if (seedLate) invalid.push('Seed and checksum did not finish before planned cell start');
  if (cell.live && live) {
    if (live.lateBatches) invalid.push(`Live batches more than ${liveCommitLimitMs} ms late: ${live.lateBatches}`);
    if (live.committedRows < live.scheduledRows)
      invalid.push(`Live row shortfall: ${live.committedRows} committed of ${live.scheduledRows} scheduled`);
  }
  if (boundaries.some(boundary => !samplePresent(boundary.sample))) invalid.push('Missing sweep sample');

  for (let index = 1; index < boundaries.length; index++) {
    const end = boundaries[index];
    const status = sweep(boundaries[index - 1], end, cell.organizations);
    const complete = status.eligible && samplePresent(end.sample);
    sweeps.push({ index, ...status, complete });
    if (status.early || status.spacingSeconds <= 0) invalid.push(`Sweep ${index} arrived early or out of order`);
    if (!complete || !end.sample) {
      incomplete++;
      continue;
    }
    if (!incomplete) initialRun++;
    if (end.sample.cutoffUs !== cutoff(end.atUs, lastComplete?.atUs)) invalid.push(`Wrong cutoff at sweep ${index}`);
    if (lastComplete?.sample) {
      const previous = lastComplete.sample.aligned;
      const current = end.sample.aligned;
      if (grew(current.total, previous.total)) failures.push(`Sweep ${index}: total backlog grew`);
      for (const [organization, value] of Object.entries(current.organizations)) {
        if (!previous.organizations[organization]) invalid.push(`Sweep ${index}: Organization set changed`);
        else if (grew(value, previous.organizations[organization])) failures.push(`Sweep ${index}: ${organization} backlog grew`);
      }
      if (Object.keys(current.organizations).length !== Object.keys(previous.organizations).length)
        invalid.push(`Sweep ${index}: Organization set changed`);
    }
    lastComplete = end;
  }
  if (initialRun < 3) invalid.push('Fewer than three consecutive complete sweeps beginning at sweep 1');
  if (incomplete > 1) invalid.push('More than one incomplete sweep');

  const reach = polls.find(poll => poll.rows !== null && poll.rows < cell.initialRows)?.elapsedMs ?? null;
  const completion = polls.find(poll => poll.rows === 0)?.elapsedMs ?? null;
  if (cell.initialRows) {
    if (polls.length !== cell.seconds - 1 || polls.some((poll, i) => poll.second !== i + 1 || poll.rows === null))
      invalid.push('Missing completion poll');
    if (completion === null || completion > completionSeconds * 1000 || completion >= cell.seconds * 1000)
      failures.push('Initial rows did not reach zero by the completion threshold and before cell end');
  }
  const verdict: Verdict = invalid.length ? 'INVALID' : failures.length ? 'FAIL' : 'PASS';
  const late = sweeps.filter(s => s.extraSeconds > 0);
  return {
    verdict, invalid, failures, sweeps, incomplete, initialRun,
    lateSweeps: late.length, lateExtraSeconds: late.reduce((total, s) => total + s.extraSeconds, 0),
    initialBacklog: cell.initialRows ? {
      reachMs: reach, reachedWithinDiagnostic: reach !== null && reach <= reachSeconds * 1000,
      completionMs: completion,
    } : null,
  };
}

export function overall(r1: Verdict, r2: Verdict, n0: Verdict): Verdict {
  if ([r1, r2, n0].includes('INVALID') || n0 === 'PASS') return 'INVALID';
  return r1 === 'PASS' && r2 === 'PASS' ? 'PASS' : 'FAIL';
}
