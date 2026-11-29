import { basename, join, resolve } from 'node:path';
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

function invocation(job: Job) {
  const [node, script, ...args] = job.command;
  if (basename(node) !== 'node' || !script || resolve(job.worktree, script) !== join(job.worktree, 'load/move/run.ts')) return null;
  try {
    const { values, tokens } = parseRunArgs(args);
    const options = tokens.filter(t => t.kind === 'option');
    if (!values.out || options.filter(t => t.name === 'out').length !== 1 ||
        options.filter(t => t.name === 'rehearsal').length > 1) return null;
    const shape = [...job.command];
    for (const token of options.toReversed()) {
      const index = token.index + 2;
      if (token.name === 'rehearsal') shape.splice(index, 1);
      if (token.name === 'out') shape.splice(index, token.inlineValue ? 1 : 2, '--out');
    }
    return { values, shape, out: resolve(job.worktree, values.out) };
  } catch { return null; }
}

const sameShape = (a: string[], b: string[]) => a.length === b.length && a.every((arg, i) => arg === b[i]);

function finishTime(status: Record<string, unknown>, label: string) {
  const time = typeof status.finished === 'string' ? Date.parse(status.finished) : NaN;
  if (!Number.isFinite(time)) throw new Error(`${label} has no valid finished time`);
  return time;
}

function checkRehearsal(job: Job, reference: NonNullable<Job['rehearsal']>, read: Read): void {
  const formal = invocation(job);
  if (!formal || formal.values.rehearsal || formal.values.smoke) throw new Error('expected a recorded Move command with one --out');
  const { orderedSteps } = selectRun(formal.values);
  if (formal.out !== resolve(job.out)) throw new Error('formal command --out does not match its queue output');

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
  const rehearsal = invocation(selected);
  if (!rehearsal?.values.rehearsal || !sameShape(rehearsal.shape, formal.shape))
    throw new Error(`rehearsal job ${name} command must match the formal command with --rehearsal and its own --out`);
  if (rehearsal.out !== resolve(selected.out)) throw new Error(`rehearsal job ${name} command --out does not match its queue output`);

  const label = `rehearsal job ${name} status.json`;
  const status = readObject(read, join(selected.out, 'status.json'), label);
  for (const [field, expected] of Object.entries({ mode: 'rehearsal', outcome: 'success', summaryFailed: false, sampling: true })) {
    if (status[field] !== expected) throw new Error(`${label} must have ${field}=${expected}`);
  }
  const complete = Array.isArray(status.complete) ? status.complete : [];
  const missing = orderedSteps.map(stepId).filter(stage => !complete.includes(stage));
  if (missing.length) throw new Error(`${label} is missing completed stages ${missing.join(', ')}`);
  if (!Array.isArray(status.checks) || status.checks.length === 0) throw new Error(`${label} has no recorded checks`);
  for (const check of status.checks) {
    if (!isObject(check) || typeof check.name !== 'string' || !check.name.trim() ||
        typeof check.passed !== 'boolean' || typeof check.detail !== 'string') throw new Error(`${label} has an invalid check`);
    if (!check.passed) throw new Error(`rehearsal check failed: ${check.name}${check.detail ? ` (${check.detail})` : ''}`);
  }

  const finished = finishTime(status, label);
  // Queue names are unique. Compare every matching rehearsal, including retries under a new name.
  for (const other of queue.jobs) {
    if (other === selected) continue;
    const candidate = invocation(other);
    if (!candidate?.values.rehearsal || !sameShape(candidate.shape, formal.shape)) continue;
    const otherLabel = `rehearsal job ${other.name} status.json`;
    const otherStatus = readObject(read, join(other.out, 'status.json'), otherLabel);
    if (finishTime(otherStatus, otherLabel) > finished) throw new Error(`rehearsal job ${other.name} finished later than ${name}`);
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
