import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { docker } from '../bench.ts';
import { callerLock, checkIdle, hostPlacement } from '../d3r-leak/host.ts';
import { cleanup, containers, names, type Names } from '../d3r-churn/cluster.ts';
import { ownedPids } from '../d3r-churn/host-guard.ts';
import { git, loadManifest } from '../d3r-churn/manifest.ts';
import { refuseLeftovers } from '../runtime.ts';
import { scratchName } from './fixture.ts';
import { editTermsPath } from './operation.ts';
import { options, type Options } from './options.ts';
import { jsonName, log, logPrefix, readProgress, temporaryName, writeProgress, writeReport, type Run } from './report.ts';
import { reason, worker } from './worker.ts';

const workerKey = 'FUKULOW_D3R_CHURN_WAL_WORKER';
type Lock = ReturnType<typeof callerLock>;
type Worker = {resources: Names; parent: number; session?: string};

async function supervise(args: Options, argv: string[], resources: Names, initial: Run, lock?: Lock) {
  const envelope: Worker = {resources, parent: process.pid, session: lock?.session};
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...argv], {
    stdio: ['ignore', 'pipe', 'pipe'], detached: true, env: {...process.env, [workerKey]: JSON.stringify(envelope)},
  });
  let unexpected = '';
  createInterface({input: child.stdout}).on('line', line => log(line));
  createInterface({input: child.stderr}).on('line', line => {
    if (!line.startsWith(logPrefix)) unexpected = (unexpected + line + '\n').slice(-4096);
    log(line, true);
  });
  const errors: string[] = [];
  let closed = false;
  let exitCode = 0;
  let guardChecks = 0;
  const stop = (code: number, why: string) => {
    exitCode ||= code;
    errors.push(why);
    if (child.pid && !closed) {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') errors.push(`Stopping diagnostic worker — ${reason(error)}`);
      }
    }
  };
  const guard = (owned: string[]) => {
    if (!lock || exitCode) return;
    guardChecks++;
    try {
      assert.deepEqual(callerLock(), lock, 'Launcher identity changed');
      checkIdle(owned, [...(child.pid && !closed ? [child.pid] : []), ...ownedPids(owned)]);
    } catch (error) {
      stop(1, `Host guard — ${reason(error)}`);
    }
  };
  const timer = lock && setInterval(() => guard(containers(resources)), 10_000);
  const sigint = () => stop(130, 'Interrupted by SIGINT');
  const sigterm = () => stop(143, 'Interrupted by SIGTERM');
  process.on('SIGINT', sigint);
  process.on('SIGTERM', sigterm);
  try {
    const code = await new Promise<number>(resolve => {
      child.once('error', error => { errors.push(`Worker startup — ${reason(error)}`); });
      child.once('close', status => resolve(status ?? 1));
    });
    closed = true;
    clearInterval(timer);
    guard(containers(resources));
    let run = initial;
    try { run = readProgress(args.out); }
    catch (error) { errors.push(`Reading diagnostic progress — ${reason(error)}`); }
    try {
      cleanup(resources);
      run.cleanupVerified = true;
    } catch (error) {
      run.cleanupVerified = false;
      errors.push(`Docker cleanup — ${reason(error)}`);
    }
    for (const file of [scratchName, temporaryName]) {
      try { rmSync(join(args.out, file), {force: true, recursive: file === scratchName}); }
      catch (error) { errors.push(`Removing diagnostic scratch — ${reason(error)}`); }
    }
    await new Promise<void>(resolve => setImmediate(resolve));
    guard([]);
    if (lock) run.host = {guardChecks};
    if (code && !run.errors.length && !errors.length) errors.push(unexpected.trim() || 'Diagnostic worker exited before completing');
    run.errors.push(...errors.map(error => run.current ? `${run.current} — ${error}` : error));
    run.finishedAt = new Date().toISOString();
    writeReport(args.out, run);
    for (const error of errors) log(error, true);
    log(`Report saved to ${join(args.out, jsonName)}`);
    return exitCode || code || Number(run.errors.length > 0);
  } finally {
    clearInterval(timer);
    process.off('SIGINT', sigint);
    process.off('SIGTERM', sigterm);
  }
}

async function main(argv: string[]) {
  const args = options(argv);
  const envelope = process.env[workerKey];
  if (envelope) {
    const {resources, parent, session}: Worker = JSON.parse(envelope);
    assert.equal(parent, process.ppid, 'Worker requires its supervising process');
    await worker(args, resources, session);
    return;
  }
  const editTermsBlobSha = git('hash-object', '--no-filters', editTermsPath);
  mkdirSync(args.out, {mode: 0o700});
  const run: Run = {mode: args.smoke ? 'smoke' : 'backfill', rows: args.rows, startedAt: new Date().toISOString(),
    editTermsBlobSha, phases: [], errors: []};
  let lock: Lock | undefined;
  try {
    lock = args.smoke ? undefined : callerLock();
    if (lock) {
      hostPlacement();
      checkIdle([], []);
    }
    loadManifest();
    refuseLeftovers(docker);
  } catch (error) {
    run.errors.push(`Preflight — ${reason(error)}`);
    run.finishedAt = new Date().toISOString();
    writeReport(args.out, run);
    throw error;
  }
  writeProgress(args.out, run);
  process.exitCode = await supervise(args, argv, names(), run, lock);
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    log(reason(error), true);
    process.exitCode = 1;
  }
}
