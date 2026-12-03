import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, existsSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { git, installProbe, portedTest } from './backport.ts';
import { criterion, type BisectRole, type CommitSamples } from './bisect-search.ts';
import { throughputRate } from './throughput.ts';

type Probe = { out: string; env: NodeJS.ProcessEnv; workers: number; rounds: number; signal: AbortSignal };

export async function measureCommit(root: string, worktree: string, commit: string, role: BisectRole,
  probe: Probe): Promise<CommitSamples> {
  const samples: number[] = [];
  try {
    git(root, 'worktree', 'add', '--detach', worktree, commit);
    installProbe(worktree);
    for (let index = 1; index <= criterion.runs_per_commit; index++) {
      const log = `${role}-${commit}-${index}.log`;
      const file = join(probe.out, log);
      const failure = await runProbe(worktree, file, probe);
      const text = readFileSync(file, 'utf8');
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
    return { samples };
  } finally {
    if (existsSync(join(worktree, '.git'))) git(root, 'worktree', 'remove', '--force', worktree);
  }
}

function outcomeClasses(text: string): unknown[] {
  return text.split('\n').filter(line => line.startsWith('{')).flatMap(line => {
    try {
      const summary = JSON.parse(line);
      return summary.record === 'reconnect_probe' && summary.outcome_classes ? [summary.outcome_classes] : [];
    } catch {
      return [];
    }
  });
}

async function runProbe(worktree: string, log: string, { env, signal }: Probe): Promise<string | null> {
  signal.throwIfAborted();
  const fd = openSync(log, 'wx');
  try {
    const cargo = spawn('cargo', ['test', '--release', '--locked', '-p', 'fukulow-server', '--lib',
      portedTest, '--', '--ignored', '--exact', '--nocapture'], {
      cwd: worktree, env, detached: true, stdio: ['ignore', fd, fd],
    });
    const stopCargo = () => {
      if (!cargo.pid) return;
      // Cargo can have compiler or test children using the checkout and the database.
      try {
        process.kill(-cargo.pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') console.error(error);
      }
    };
    signal.addEventListener('abort', stopCargo, { once: true });
    try {
      const [status, terminatedBy] = await once(cargo, 'exit');
      signal.throwIfAborted();
      return status === 0 ? null : `cargo exited with ${status ?? terminatedBy}`;
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(`probe failed, see ${log}`, { cause: error });
    } finally {
      signal.removeEventListener('abort', stopCargo);
    }
  } finally {
    closeSync(fd);
  }
}
