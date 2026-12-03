import { closeSync, existsSync, openSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { git, installProbe, portedTest } from './backport.ts';
import { lingeringProbe, type probeProcesses } from './bisect-process.ts';
import { criterion, type BisectRole, type CommitSamples } from './bisect-search.ts';
import { throughputRate } from './throughput.ts';

type Probe = {
  out: string; env: NodeJS.ProcessEnv; workers: number; rounds: number; signal: AbortSignal;
  processes: ReturnType<typeof probeProcesses>;
};

export async function measureCommit(root: string, worktree: string, commit: string, role: BisectRole,
  probe: Probe, interval?: { visit: number; sampleStarts: string; probeSource: string }): Promise<CommitSamples> {
  const samples: number[] = [];
  let index: number | undefined;
  let log: string | undefined;
  try {
    try {
      git(root, 'worktree', 'add', '--detach', worktree, commit);
      installProbe(worktree, interval?.probeSource);
      for (let sample = 1; sample <= criterion.runs_per_commit; sample++) {
        index = sample;
        log = `${interval ? `visit-${interval.visit}-` : ''}${role}-${commit}-${index}.log`;
        const file = join(probe.out, log);
        const before = interval ? startsSize(interval.sampleStarts) : 0;
        const failure = await runProbe(worktree, file, probe);
        const text = readFileSync(file, 'utf8');
        if (interval && (failure === lingeringProbe ||
          startsSize(interval.sampleStarts) <= before || !/^running 1 test$/m.test(text))) {
          throw new Error(failure ?? 'expected the probe runner to start exactly one test');
        }
        if (interval && probeSummaries(text).some(row => row.status === 'INVALID setup')) {
          throw new Error('probe reported invalid setup');
        }
        let rate;
        try {
          rate = throughputRate(text, probe.workers, probe.rounds);
        } catch (error) {
          const rejection = error instanceof Error ? error.message : String(error);
          const reason = failure ? `${rejection} (${failure})` : rejection;
          return { samples, invalid_sample: { index, log, reason, outcome_classes: outcomeClasses(text) } };
        }
        if (failure) return { samples, invalid_sample: { index, log, reason: failure, outcome_classes: outcomeClasses(text) } };
        samples.push(rate);
      }
      index = undefined;
      log = undefined;
      return { samples };
    } finally {
      if (probe.processes.stopped && existsSync(join(worktree, '.git'))) git(root, 'worktree', 'remove', '--force', worktree);
    }
  } catch (error) {
    if (!interval) throw error;
    return { samples, harness_error: { index, log, reason: error instanceof Error ? error.message : String(error) } };
  }
}

function startsSize(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0;
}

function probeSummaries(text: string): Record<string, unknown>[] {
  return text.split('\n').filter(line => line.startsWith('{')).flatMap(line => {
    try {
      const summary = JSON.parse(line);
      return summary.record === 'reconnect_probe' ? [summary] : [];
    } catch {
      return [];
    }
  });
}

function outcomeClasses(text: string): unknown[] {
  return probeSummaries(text).flatMap(row => row.outcome_classes ? [row.outcome_classes] : []);
}

async function runProbe(worktree: string, log: string, { env, signal, processes }: Probe) {
  signal.throwIfAborted();
  const fd = openSync(log, 'wx');
  try {
    return await processes.run(['cargo', 'test', '--release', '--locked', '-p', 'fukulow-server', '--lib',
      portedTest, '--', '--ignored', '--exact', '--nocapture'], { cwd: worktree, env, fd, signal });
  } catch (error) {
    if (!processes.stopped) throw error;
    signal.throwIfAborted();
    throw new Error(`probe failed, see ${log}`, { cause: error });
  } finally {
    closeSync(fd);
  }
}
