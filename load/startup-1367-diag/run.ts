import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check, gitFile, proxyFiles, runs } from './check.ts';
import { attribute, type Attribution } from './db.ts';
import { claim, refuseBusy, waitQuiet } from './host.ts';
import { arms, config, endpoints, label, plan, routes, shuffler, type Arm } from './plan.ts';
import { replayer, type Sample, type StartProxy } from './replay.ts';
import { markdown, report } from './report.ts';
import { docker, stack, verifyImages } from './stack.ts';

async function run() {
  refuseBusy();
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase();
  const uid = randomUUID().slice(0, 8);
  const out = join(runs, `chain-1367-diag-${stamp}-${uid}`);
  mkdirSync(out, { mode: 0o700 });
  const note = (message: string) => {
    const line = `${label} | ${new Date().toISOString()} | ${message}`;
    console.log(line);
    appendFileSync(join(out, 'run.log'), `${line}\n`);
  };
  const controller = new AbortController();
  const { signal } = controller;
  const onSignal = (name: NodeJS.Signals) => controller.abort(new Error(`Stopped by ${name}`));
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(name, onSignal);
  const samples: Sample[] = [];
  const db: Attribution[] = [];
  const errors: string[] = [];
  const projects: ReturnType<typeof stack>[] = [];
  const clients = new Map<Arm, Awaited<ReturnType<typeof replayer>>>();
  const work = new Map<Arm, ReturnType<typeof stack>>();
  let ownership: ReturnType<typeof claim> | undefined;
  let temporary: string | undefined;
  let phase = 'setup';
  let busyState = 'unclaimed';
  try {
    note(`Output directory ${out}`);
    const findForeign = await check();
    await waitQuiet(findForeign, note, signal);
    signal.throwIfAborted();
    ownership = claim(out);
    busyState = 'held';
    if (docker(['ps', '-q'])) throw new Error('A container started before the diagnostic acquired HOST-BUSY');
    verifyImages();

    temporary = mkdtempSync(join(tmpdir(), 'fukulow-1367-diag-'));
    for (const file of proxyFiles) writeFileSync(join(temporary, file), gitFile(`web/scripts/${file}`));
    const proxyUrl = pathToFileURL(join(temporary, proxyFiles[0]));
    const { startStartupProxy } = await import(proxyUrl.href) as { startStartupProxy: StartProxy };
    const subnet = randomInt(128, 255);
    const block = randomInt(0, 255);
    for (const [i, arm] of arms.entries()) {
      ownership.assertOwned();
      note(`Preparing ${arm} from ${config.images[arm].digest}`);
      const local = stack(`fukulow-1367-diag-${uid}-${arm.toLowerCase()}`, arm, `10.${subnet}.${block + i}`, signal);
      work.set(arm, local);
      projects.push(local);
      const client = await replayer(await local.start(), arm, startStartupProxy, signal);
      clients.set(arm, client);
      await client.preflight();
    }
    const shuffle = shuffler(config.seed);
    for (const drain of ['fast', 'paced'] as const) {
      phase = `${drain} timing`;
      for (let round = 0; round < config.warmups + config.samples; round++) {
        ownership.assertOwned();
        const warmup = round < config.warmups;
        if (round % 10 === 0) note(`${phase}, round ${round + 1}/${config.warmups + config.samples}`);
        for (const row of shuffle(plan(drain))) {
          const requests = await clients.get(row.arm)!.replay(row);
          const sample = { ...row, round, warmup, requests };
          samples.push(sample);
          appendFileSync(join(out, 'timing.jsonl'), JSON.stringify({ label, ...sample }) + '\n');
        }
      }
    }

    phase = 'database attribution';
    for (const arm of arms) await work.get(arm)!.tracking(true);
    const batches = arms.flatMap((arm) => routes.flatMap((route) =>
      endpoints(arm).map((endpoint) => ({ arm, route, endpoint }))));
    for (const { arm, route, endpoint } of shuffle(batches)) {
      ownership.assertOwned();
      note(`Attributing ${arm} ${route} ${endpoint}`);
      const row = await attribute(work.get(arm)!.sql, route, endpoint, arm, config.dbSamples, async () => {
        const r = await clients.get(arm)!.direct(route, endpoint);
        return { endpoint, start: r.start, headers: r.headers, end: r.end, bytes: r.bytes };
      }, signal);
      db.push(row);
      appendFileSync(join(out, 'database.jsonl'), JSON.stringify({ label, ...row }) + '\n');
    }
    signal.throwIfAborted();
    phase = 'complete';
  } catch (error) {
    errors.push(`${phase}: ${String(error)}`);
  } finally {
    for (const client of clients.values()) {
      try { await client.close(); } catch (error) { errors.push(`Client cleanup: ${String(error)}`); }
    }
    let composeStopped = true;
    for (const project of projects.reverse()) {
      try { project.stop(); } catch (error) {
        composeStopped = false;
        errors.push(`Compose cleanup: ${String(error)}`);
      }
    }
    if (ownership && composeStopped) {
      try { ownership.release(); busyState = 'released'; } catch (error) { errors.push(String(error)); }
    }
    if (temporary) {
      try { rmSync(temporary, { recursive: true, force: true }); } catch (error) { errors.push(String(error)); }
    }
    for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.removeListener(name, onSignal);
    for (const error of errors) note(error);
    const state = {
      label, status: errors.length ? 'stopped' : 'complete', phase, busyState, config, errors,
      projects: projects.map(({ project }) => project),
    };
    const data = report(samples, db);
    writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...state, ...data }, null, 2) + '\n');
    const header = [`# #1367 C7 ${label}`, `Run ${state.status} at phase “${phase}”. HOST-BUSY ${busyState}.`,
      ...errors.map((error) => `- ${error}`)].join('\n\n');
    writeFileSync(join(out, 'summary.md'), `${header}\n\n${markdown(data)}\n`);
    note(`Run ${state.status}. HOST-BUSY ${busyState}.`);
    if (errors.length) process.exitCode = 1;
  }
}

try {
  if (process.argv.length === 3 && process.argv[2] === '--check') {
    await check();
    console.log(`${label} | Dry check passed. 36 fast sets, 28 paced sets, 10 DB batches. No Docker calls.`);
  } else if (process.argv.length === 2) {
    await run();
  } else {
    throw new Error('Usage: waiter.sh [--check]');
  }
} catch (error) {
  console.error(`${label} | ${String(error)}`);
  process.exitCode = 1;
}
