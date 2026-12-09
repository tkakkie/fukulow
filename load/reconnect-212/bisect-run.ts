import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { claimBisectLaunch } from './bisect-launch.ts';
import { searchInterval, type IntervalVisit } from './bisect-interval.ts';
import { measureCommit } from './bisect-probe.ts';
import { probeProcesses } from './bisect-process.ts';
import { searchBisect, type BisectRole, type BisectStep } from './bisect-search.ts';

type IntervalProbe = { sampleStarts: string; probeSource: string };

export async function runBisect(root: string, commits: string[], out: string, interval?: IntervalProbe): Promise<number> {
  const stop = new AbortController();
  let signalExit: number | undefined;
  const onSignal = (signal: 'SIGINT' | 'SIGTERM') => {
    if (stop.signal.aborted) return;
    signalExit = 128 + constants.signals[signal];
    stop.abort(new Error(`received ${signal}`));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  try {
    const launch = claimBisectLaunch(process.env);
    const processes = probeProcesses();
    const watchClaim = setInterval(() => {
      if (stop.signal.aborted || processes.stopped) return;
      try { launch.check(); } catch (error) { stop.abort(error); }
    }, 1_000);
    try {
      const exit = await run(root, commits, out, stop.signal, launch.check, processes, interval);
      return signalExit ?? exit;
    } finally {
      clearInterval(watchClaim);
      if (processes.stopped) launch.release();
    }
  } catch (error) {
    if (!stop.signal.aborted) throw error;
    console.error(error);
    return signalExit ?? 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

function size(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

async function run(root: string, commits: string[], out: string, signal: AbortSignal, checkLaunch: () => void,
  processes: ReturnType<typeof probeProcesses>, interval?: IntervalProbe) {
  if (!process.env.DATABASE_URL) throw new Error('set DATABASE_URL to disposable PostgreSQL');
  const workers = size('WORKERS', 128);
  const rounds = size('ATTEMPTS', 40);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CARGO_TARGET_DIR: resolve(process.env.CARGO_TARGET_DIR ?? join(out, 'target')),
    MEASURE_RECONNECT_MODE: 'throughput',
    WORKERS: String(workers),
    ATTEMPTS: String(rounds),
  };
  delete env.RECONNECT_APP_ROLE;
  delete env.RECONNECT_PG_STAT_STATEMENTS;
  mkdirSync(dirname(out), { recursive: true });
  mkdirSync(out);
  const steps = join(out, 'steps.jsonl');
  writeFileSync(steps, '', { flag: 'wx' });
  const scratch = mkdtempSync(join(tmpdir(), 'fukulow-reconnect-212-'));
  try {
    const worktree = join(scratch, 'checkout');
    const measure = (commit: string, role: BisectRole, visit = 0) => {
      signal.throwIfAborted();
      checkLaunch();
      return measureCommit(root, worktree, commit, role, { out, env, signal, workers, rounds, processes },
        interval && { ...interval, visit });
    };
    const record = (step: BisectStep | IntervalVisit) => {
      const row = JSON.stringify({ ...step, workers, rounds });
      appendFileSync(steps, `${row}\n`);
      console.log(row);
    };
    const emitResult = (result: unknown) => {
      writeFileSync(join(out, 'result.json'), `${JSON.stringify(result, null, 2)}\n`, { flag: 'wx' });
      console.log(JSON.stringify(result));
    };
    if (interval) {
      const result = await searchInterval(commits, measure, record);
      emitResult(result);
      if (result.outcome === 'harness_error') return 1;
      signal.throwIfAborted();
      return 0;
    }
    const result = await searchBisect(commits, measure, record);
    if (result.outcome !== 'stopped') signal.throwIfAborted();
    emitResult(result);
    if (result.suspect_intervals.length > 0) {
      console.log('Suspect intervals for maintainer review:');
      for (const { from, to, reason } of result.suspect_intervals) console.log(`${from}..${to} (${reason})`);
    }
    return result.outcome === 'confirmed' ? 0 : 1;
  } finally {
    if (processes.stopped) rmSync(scratch, { recursive: true, force: true });
  }
}
