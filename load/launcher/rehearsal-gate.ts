import { basename, join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { stepId } from '../move/plan.ts';
import { parseRunArgs, selectRun } from '../move/run-selection.ts';
import { parseQueue, type Job } from './queue.ts';

type Read = (path: string) => string | null;
const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function readArtifact(read: Read, path: string, label: string) {
  const text = read(path);
  if (text === null) throw new Error(`${label} is missing or unreadable`);
  return text;
}

function readObject(read: Read, path: string, label: string) {
  const text = readArtifact(read, path, label);
  let value: unknown;
  try { value = JSON.parse(text); } catch { throw new Error(`${label} is invalid JSON`); }
  if (!isObject(value)) throw new Error(`${label} must contain a JSON object`);
  return value;
}

function invocation(job: Job, label: string) {
  const [node, script, ...args] = job.command;
  if (!script || resolve(job.worktree, script) !== resolve(job.worktree, 'load/move/run.ts')) return null;
  try {
    if (basename(node) !== 'node') throw new Error('expected node for load/move/run.ts');
    const { values, tokens } = parseRunArgs(args);
    const optionTokens = tokens.filter(t => t.kind === 'option');
    const { out, rehearsal, sizes: _sizes, round: _round, 'send-rate': _sendRate, ...options } = values;
    if (!out || optionTokens.filter(t => t.name === 'out').length !== 1) throw new Error('expected exactly one --out');
    if (optionTokens.filter(t => t.name === 'rehearsal').length > 1) throw new Error('duplicate --rehearsal');
    if (resolve(job.worktree, out) !== resolve(job.out)) throw new Error('--out does not match its queue output');

    const run = selectRun(values);
    const { mode, selection } = run;
    if (!selection && (!values.commit || !values.image)) throw new Error('expected --commit and --image');
    // The full stage sequence captures the effective sizes and round before rehearsal narrows it.
    const { orderedSteps } = rehearsal ? selectRun({ ...values, rehearsal: false }) : run;
    const stages = orderedSteps.map(stepId);
    const shape = { ...options, diagnostic: Boolean(selection), smoke: mode === 'smoke',
      commit: selection?.commit ?? values.commit, 'read-lanes': selection?.readLanes, 'send-rate': selection?.sendRate, stages };
    return { mode, shape };
  } catch (error) {
    throw new Error(`${label}: ${error instanceof Error ? error.message : 'invalid Move command'}`);
  }
}

function finishTime(status: Record<string, unknown>, label: string) {
  const time = typeof status.finished === 'string' ? Date.parse(status.finished) : NaN;
  if (!Number.isFinite(time)) throw new Error(`${label} has no valid finished time`);
  return time;
}

function checkRehearsal(job: Job, reference: NonNullable<Job['rehearsal']>, read: Read): void {
  const formal = invocation(job, 'formal command');
  if (formal?.mode !== 'recorded') throw new Error('expected a recorded Move command with one --out');

  const { chainDir, job: name } = reference;
  const result = readObject(read, join(chainDir, 'launcher.out'), 'rehearsal launcher.out');
  if (result.outcome !== 'done') throw new Error('rehearsal launcher.out must have outcome done');
  const exits = Array.isArray(result.jobs) ? result.jobs.filter(row => isObject(row) && row.name === name) : [];
  if (exits.length !== 1 || exits[0].exit !== 0) throw new Error(`rehearsal job ${name} has no unique exit 0 in launcher.out`);

  const queueText = readArtifact(read, join(chainDir, 'queue.json'), 'rehearsal queue.json');
  let queue;
  try { queue = parseQueue(queueText); } catch { throw new Error('rehearsal queue.json is invalid'); }
  const selected = queue.jobs.find(row => row.name === name);
  if (!selected) throw new Error(`rehearsal job ${name} is missing from queue.json`);
  if (selected.commit !== job.commit) throw new Error(`rehearsal job ${name} used a different worktree commit`);
  const rehearsal = invocation(selected, `rehearsal job ${name} command`);
  if (rehearsal?.mode !== 'rehearsal' || !isDeepStrictEqual(rehearsal.shape, formal.shape))
    throw new Error(`rehearsal job ${name} command must match the formal command with --rehearsal and its own --out`);

  const label = `rehearsal job ${name} status.json`;
  const status = readObject(read, join(selected.out, 'status.json'), label);
  for (const [field, expected] of Object.entries({ mode: 'rehearsal', outcome: 'success', summaryFailed: false, sampling: true })) {
    if (status[field] !== expected) throw new Error(`${label} must have ${field}=${expected}`);
  }
  const complete = Array.isArray(status.complete) ? status.complete : [];
  const missing = formal.shape.stages.filter(stage => !complete.includes(stage));
  if (missing.length) throw new Error(`${label} is missing completed stages ${missing.join(', ')}`);
  if (!Array.isArray(status.checks) || status.checks.length === 0) throw new Error(`${label} has no recorded checks`);
  for (const check of status.checks) {
    if (!isObject(check) || typeof check.name !== 'string' || !check.name.trim() ||
        typeof check.passed !== 'boolean' || typeof check.detail !== 'string') throw new Error(`${label} has an invalid check`);
    if (!check.passed) throw new Error(`rehearsal check failed: ${check.name}${check.detail ? ` (${check.detail})` : ''}`);
  }

  const finished = finishTime(status, label);
  // Parse Move commands before filtering by shape so malformed retries cannot be skipped.
  for (const other of queue.jobs) {
    if (other === selected) continue;
    const candidate = invocation(other, `rehearsal chain job ${other.name} command`);
    if (candidate?.mode !== 'rehearsal' || !isDeepStrictEqual(candidate.shape, formal.shape)) continue;
    const otherLabel = `rehearsal job ${other.name} status.json`;
    const otherStatus = readObject(read, join(other.out, 'status.json'), otherLabel);
    const otherFinished = finishTime(otherStatus, otherLabel);
    if (otherFinished >= finished) {
      const when = otherFinished === finished ? 'at the same time as' : 'later than';
      throw new Error(`rehearsal job ${other.name} finished ${when} ${name}`);
    }
  }
}

export function rehearsalProblem(job: Job, read: Read): string | null {
  if (!job.rehearsal) return null;
  try {
    checkRehearsal(job, job.rehearsal, read);
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : 'rehearsal verification failed';
  }
}
