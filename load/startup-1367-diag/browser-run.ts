import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, writeFileSync } from 'node:fs';
import { loadavg, release } from 'node:os';
import { join } from 'node:path';
import { check } from './check.ts';
import { claim, waitQuiet } from './host.ts';
import { docker, stack, verifyImages } from './stack.ts';
import { arms, config, label, routes, type Arm, type Route } from './plan.ts';
import { STARTUP_THROTTLE } from '../../web/scripts/first-paint-startup-treatment.ts';
import type { BrowserInput, BrowserWorker, LaunchWorker } from './browser-artifact.ts';
import { bounded, canLaunch } from './browser-deadline.ts';
import { createBrowserOutput, refuseBrowserRun, watchCpu } from './browser-host.ts';
import { budget, pairBudget, type Pair } from './browser-matrix.ts';
import { nodeWorker, type NodeWorker } from './browser-node.ts';
import { newPairState, visitPair } from './browser-pairs.ts';
import type { FrozenRead } from './browser-reads.ts';
import { browserMarkdown, browserReport } from './browser-report.ts';

export async function runBrowserDiagnostic(out: string, schedule: Pair[]) {
  refuseBrowserRun(out);
  createBrowserOutput(out);
  const note = (message: string) => {
    const line = `${label} | ${new Date().toISOString()} | ${message}`;
    appendFileSync(join(out, 'run.log'), line + '\n');
    console.log(line);
  };
  const raw = (file: string, data: object) => appendFileSync(join(out, file), JSON.stringify({ label, ...data }) + '\n');
  const stop = new AbortController();
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const interrupted = () => stop.abort();
  for (const signal of signals) process.on(signal, interrupted);

  const state = newPairState();
  const stacks = new Map<Arm, ReturnType<typeof stack>>();
  const browser = new Map<Arm, BrowserWorker>();
  const replay = new Map<Arm, NodeWorker>();
  const inputs = new Map<Arm, BrowserInput>();
  const frozen = new Map<Arm, Partial<Record<Route, FrozenRead[]>>>();
  const versions: Partial<Record<Arm, string>> = {};
  const setup = { warmups: 0, captures: 0, preflight: 0, directChecks: 0 };
  let ownership: ReturnType<typeof claim> | undefined;
  let releaseHost = false;
  let launchUnconfirmed = false;
  let stopCpu: ReturnType<typeof watchCpu> | undefined;
  let start: number | undefined;
  let phase = 'host-readiness';
  let reason = 'host-readiness-incomplete';
  let complete = false;
  let prior: { arm: Arm; treatment: string } | undefined;
  const errors: string[] = [];
  const elapsed = () => start === undefined ? null : performance.now() - start;

  function writeReport(file: string, reportPhase?: string) {
    const report = browserReport(schedule, state, reason, reportPhase);
    const metadata = {
      config: { images: config.images, postgres: config.postgres, caddy: config.caddy, fixture: config.seedHash, seed: config.seed,
        rehearsal: config.rehearsal, budget, profile: STARTUP_THROTTLE, bytesPerSecond: config.bytesPerSecond },
      versions: { node: process.versions.node, chromium: versions, platform: process.platform, os: release() },
      topology: ['Chromium or Node H2 → TLS/H2 in-process proxy → TLS/H1.1 Caddy → cleartext app', 'Node direct → cleartext H1.1 app',
        'WebSocket upgrade → TLS/H1.1 proxy → TLS/H1.1 Caddy'],
      clock: { nodeTimeOrigin: performance.timeOrigin, capStart: start ?? null }, elapsedMs: elapsed(),
      status: reportPhase === 'primary' || (complete && !errors.length) ? 'complete' : 'partial',
      stoppedAt: phase, setup, errors, releaseHost, projects: [...stacks.values()].map(item => item.project),
    };
    writeFileSync(join(out, file + '.json'), JSON.stringify({ ...report, ...metadata }, null, 2) + '\n');
    writeFileSync(join(out, file + '.md'), browserMarkdown(report) +
      `\nStopped at ${phase}. ${releaseHost ? 'HOST-BUSY released.' : 'HOST-BUSY release pending or unclaimed.'}\n`);
  }

  function forArm(arm: Arm) {
    const worker = browser.get(arm);
    const client = replay.get(arm);
    const routes = frozen.get(arm);
    if (!worker || !client || !routes) throw new Error('Arm setup incomplete');
    return { worker, client, routes };
  }

  async function preflight(signal: AbortSignal) {
    for (const arm of arms) {
      const { client, routes } = forArm(arm);
      if (!routes.root || !routes.channel) throw new Error('Frozen inputs unavailable');
      for await (const entry of client.preflight({ root: routes.root, channel: routes.channel }, signal)) {
        raw('setup.jsonl', { phase: 'replay-preflight', arm, elapsedMs: elapsed(), ...entry });
        if (entry.kind === 'endpoint') {
          setup.directChecks++;
          prior = { arm, treatment: 'preflight-direct-endpoint' };
        } else {
          setup.preflight++;
          prior = { arm, treatment: `preflight-${entry.mode}` };
          if (entry.result.failures.length) throw new Error('Replay preflight validation failed');
        }
      }
    }
  }

  try {
    note('Waiting for exclusive Mac host');
    const findForeign = await check();
    await waitQuiet(findForeign, note, stop.signal);
    stop.signal.throwIfAborted();
    ownership = claim(out);
    if (docker(['ps', '-q'])) throw new Error('Host no longer clear');
    verifyImages();
    const workerModule = '../../web/scripts/first-paint-startup-diag-browser.ts';
    const { launchWorker } = await import(workerModule) as { launchWorker: LaunchWorker };
    phase = 'stack-setup';
    start = performance.now();
    const runSignal = AbortSignal.any([stop.signal, AbortSignal.timeout(budget.stopLaunchMs)]);
    stopCpu = watchCpu(sample => {
      try { raw('host.jsonl', { phase, elapsedMs: elapsed(), ...sample }); }
      catch { stop.abort(); }
    });
    const uid = randomUUID().slice(0, 8);
    const subnet = randomInt(128, 255);
    const block = randomInt(0, 255);
    for (const [i, arm] of arms.entries()) {
      ownership.assertOwned();
      runSignal.throwIfAborted();
      const local = stack(`fukulow-1367-browser-${uid}-${arm.toLowerCase()}`, arm, `10.${subnet}.${block + i}`, runSignal);
      stacks.set(arm, local);
      inputs.set(arm, await local.start());
    }
    phase = 'browser-setup';
    for (const arm of arms) {
      runSignal.throwIfAborted();
      const input = inputs.get(arm);
      if (!input) throw new Error('Stack missing');
      launchUnconfirmed = true;
      const worker = await launchWorker(input, arm, out, runSignal);
      launchUnconfirmed = false;
      browser.set(arm, worker);
      replay.set(arm, nodeWorker(input, arm, worker));
      frozen.set(arm, {});
      versions[arm] = worker.version;
    }
    for (const arm of arms) {
      const { worker, routes: shapes } = forArm(arm);
      for await (const result of worker.warmups(runSignal)) {
        setup.warmups++;
        prior = { arm, treatment: 'warmup-root' };
        raw('setup.jsonl', { phase: 'warmup', arm, run: setup.warmups, elapsedMs: elapsed(), result });
      }
      for (const route of routes) for (const profile of ['unthrottled', 'throttled'] as const) {
        runSignal.throwIfAborted();
        const result = await worker.capture({ route, profile, mode: 'setup', run: setup.captures + 1,
          signal: AbortSignal.any([runSignal, AbortSignal.timeout(14_000)]) });
        setup.captures++;
        prior = { arm, treatment: `setup-${route}-${profile}` };
        raw('setup.jsonl', { phase: 'freeze', arm, route, profile, elapsedMs: elapsed(), result });
        if (result.failures.length || !result.frozen) throw new Error('Setup capture did not validate');
        if (profile === 'unthrottled') shapes[route] = result.frozen;
      }
    }

    phase = 'primary';
    reason = 'stop-launch-reserve';
    let run = 0;
    for (const [index, pair] of schedule.entries()) {
      if (!canLaunch(elapsed() ?? Infinity, pair)) break;
      runSignal.throwIfAborted();
      ownership.assertOwned();
      if (phase !== pair.row.phase) {
        if (phase === 'primary') {
          reason = 'primary-complete';
          writeReport('primary', 'primary');
        }
        phase = pair.row.phase;
        reason = 'stop-launch-reserve';
      }
      const deadline = AbortSignal.any([runSignal, AbortSignal.timeout(pairBudget(pair.row) - 6500)]);
      const timing = new Map<Arm, { start: number; end?: number; load1: number }>();
      const log = await visitPair(pair, state, deadline, async arm => {
        const { worker, client, routes } = forArm(arm);
        const frozen = routes[pair.row.route];
        if (!frozen) throw new Error('Replay inputs unavailable');
        const attempt = { start: performance.now(), load1: loadavg()[0], end: undefined as number | undefined };
        timing.set(arm, attempt);
        ++run;
        try {
          return pair.row.kind === 'node' ? await client.replay(pair.row.mode, frozen, deadline) :
            await worker.capture({ ...pair.row, frozen, signal: deadline, run });
        } finally { attempt.end = performance.now(); }
      }, visit => {
        raw('attempts.jsonl', { phase, ...visit, run, elapsedMs: elapsed(), timing: timing.get(visit.arm), prior });
        prior = { arm: visit.arm, treatment: visit.row };
      });
      raw('pairs.jsonl', { phase, elapsedMs: elapsed(), ...log });
      if (log.reason) {
        reason = log.reason;
        break;
      }
      if (index === 0) {
        phase = 'replay-preflight';
        if ((elapsed() ?? Infinity) + 120_000 > budget.stopLaunchMs) break;
        await preflight(AbortSignal.any([runSignal, AbortSignal.timeout(120_000)]));
        phase = 'primary';
      }
      complete = index === schedule.length - 1;
    }
    if (complete) reason = 'complete';
  } catch {
    reason = stop.signal.aborted ? 'interrupted' :
      (elapsed() ?? 0) >= budget.stopLaunchMs ? 'stop-launch-reserve' : `${phase}-failed`;
    errors.push(reason);
    note(`Stopped during ${phase} (${reason})`);
  } finally {
    // Two Compose teardowns fit in the reserved five minutes, even when verification times out.
    let clean = !launchUnconfirmed;
    if (launchUnconfirmed) errors.push('chromium-launch-cleanup-unconfirmed');
    for (const client of replay.values()) client.close();
    for (const worker of browser.values()) {
      try { await bounded(worker.close(), AbortSignal.timeout(9000)); }
      catch { clean = false; errors.push('browser-cleanup-unconfirmed'); }
    }
    for (const project of [...stacks.values()].reverse()) {
      try { project.stop(105_000, 8_000); }
      catch { clean = false; errors.push('compose-cleanup-unconfirmed'); }
    }
    await stopCpu?.();
    if (start !== undefined && (elapsed() ?? 0) >= budget.capMs) errors.push('hard-cap-overrun');
    try {
      writeReport('summary');
      if (ownership && clean) {
        ownership.release();
        releaseHost = true;
        writeReport('summary');
      }
    } finally {
      for (const signal of signals) process.off(signal, interrupted);
    }
    note(`Run ${complete && !errors.length ? 'complete' : 'partial'}. HOST-BUSY ${releaseHost ? 'released' : ownership ? 'retained' : 'unclaimed'}.`);
    if (!complete || errors.length) process.exitCode = 1;
  }
}
