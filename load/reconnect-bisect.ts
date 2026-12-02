import { spawnSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { git, installProbe, oldProbe, portedTest, prepareOldProbe } from './reconnect-212/backport.ts';
import { comparison, medianOfThree, throughputRate } from './reconnect-212/throughput.ts';

const { values } = parseArgs({
  options: {
    run: { type: 'boolean', default: false },
    backport: { type: 'string' },
    from: { type: 'string', default: 'c3f782b4' },
    to: { type: 'string', default: '6aadf59b' },
    out: { type: 'string', default: 'runs/212-bisect' },
  },
});
const root = git(process.cwd(), 'rev-parse', '--show-toplevel');
const busy = join(root, 'runs', 'HOST-BUSY');
const primary = resolve(root, git(root, 'rev-parse', '--git-common-dir'), '..');
const primaryBusy = join(primary, 'runs', 'HOST-BUSY');
const hostBusy = () => [busy, primaryBusy].find(existsSync);
if (values.run && hostBusy()) throw new Error('runs/HOST-BUSY exists');
if (values.backport) {
  const worktree = resolve(values.backport);
  if (values.run) throw new Error('--backport prepares a separate worktree without running measurements');
  if (existsSync(worktree)) throw new Error('--backport requires a new directory');
  prepareOldProbe(root, worktree);
  console.log(JSON.stringify({ worktree, revision: git(root, 'rev-parse', oldProbe), watermark_cap: 4 }));
} else {
  const from = git(root, 'rev-parse', '--verify', `${values.from}^{commit}`);
  const to = git(root, 'rev-parse', '--verify', `${values.to}^{commit}`);
  const history = git(root, 'rev-list', '--first-parent', to).split('\n');
  const end = history.indexOf(from);
  if (end === -1) throw new Error('--from must be on the first-parent history of --to');
  const commits = history.slice(0, end + 1).reverse();
  if (values.run) {
    const out = resolve(values.out);
    if (!process.env.DATABASE_URL) throw new Error('set DATABASE_URL to disposable PostgreSQL');
    run(commits, out);
  } else {
    console.log(JSON.stringify({ dry_run: true, mode: 'throughput', from, to, runs_per_commit: 3,
      commits: commits.length, drop_threshold: 0.05, out: values.out }));
  }
}

function size(name: string, fallback: number): number {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive integer`);
  return value;
}

function run(commits: string[], out: string): void {
  const workers = size('WORKERS', 128);
  const rounds = size('ATTEMPTS', 40);
  const env = {
    ...process.env,
    CARGO_TARGET_DIR: resolve(process.env.CARGO_TARGET_DIR ?? join(out, 'target')),
    MEASURE_RECONNECT_MODE: 'throughput',
    WORKERS: String(workers),
    ATTEMPTS: String(rounds),
  };
  delete (env as NodeJS.ProcessEnv).RECONNECT_APP_ROLE;
  delete (env as NodeJS.ProcessEnv).RECONNECT_PG_STAT_STATEMENTS;
  mkdirSync(dirname(primaryBusy), { recursive: true });
  const lock = openSync(primaryBusy, 'wx');
  try {
    writeFileSync(lock, `#212 throughput driver pid ${process.pid}\n`);
    if (busy !== primaryBusy && existsSync(busy)) throw new Error('runs/HOST-BUSY exists in this worktree');
    mkdirSync(dirname(out), { recursive: true });
    mkdirSync(out);
    const scratch = mkdtempSync(join(tmpdir(), 'fukulow-reconnect-212-'));
    let previous: number | null = null;
    try {
      for (const commit of commits) {
        const worktree = join(scratch, 'checkout');
        git(root, 'worktree', 'add', '--detach', worktree, commit);
        try {
          installProbe(worktree);
          const samples = [1, 2, 3].map(index => measure(worktree, join(out, `${commit}-${index}.log`), env, workers, rounds));
          const median = medianOfThree(samples);
          const row = JSON.stringify({ commit, workers, rounds, samples, median_successes_per_s: median,
            previous_median_successes_per_s: previous, ...comparison(previous, median) });
          appendFileSync(join(out, 'steps.jsonl'), `${row}\n`);
          console.log(row);
          previous = median;
        } finally {
          git(root, 'worktree', 'remove', '--force', worktree);
        }
      }
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  } finally {
    closeSync(lock);
    rmSync(primaryBusy);
  }
}

function measure(worktree: string, log: string, env: NodeJS.ProcessEnv, workers: number, rounds: number): number {
  const fd = openSync(log, 'wx');
  try {
    const result = spawnSync('cargo', ['test', '--release', '--locked', '-p', 'fukulow-server', '--lib',
      portedTest, '--', '--ignored', '--exact', '--nocapture'], {
      cwd: worktree, env, stdio: ['ignore', fd, fd],
    });
    if (result.status !== 0) throw new Error(`probe failed, see ${log}`, { cause: result.error ?? result.signal });
  } finally {
    closeSync(fd);
  }
  return throughputRate(readFileSync(log, "utf8"), workers, rounds);
}
