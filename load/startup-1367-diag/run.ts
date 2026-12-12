import { randomInt, randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { check, gitFile, proxyFiles, runs } from './check.ts';
import { attribute, type Attribution } from './db.ts';
import { claim, refuseBusy, waitQuiet } from './host.ts';
import { arms, config, endpoints, label, plan, routes, shuffler, timingPlan, type Arm } from './plan.ts';
import { replayer, type Sample, type StartProxy } from './replay.ts';
import { markdown, report } from './report.ts';
import { docker, stack, verifyImages } from './stack.ts';
import { caddyLogFile, parseCaddyLog } from './timing-caddy.ts';
import { joinTiming, type TimingSet } from './timing-join.ts';
import { annotateTimingProxy, type TimingProxyRecord } from './timing-proxy.ts';
import { timingMarkdown, timingReport } from './timing-report.ts';

async function run(mode: 'replay' | 'timing') {
  if (mode === 'timing' && /^sha256:0+$/.test(config.timingImage.digest)) {
    throw new Error('Set the timing image digest in plan.ts before launch');
  }
  refuseBusy();
  const stamp = new Date().toISOString().replace(/[-:.]/g, '').toLowerCase();
  const uid = randomUUID().slice(0, 8);
  const out = join(runs, `chain-1367-${mode === 'timing' ? 'timing' : 'diag'}-${stamp}-${uid}`);
  const caddyDir = join(out, 'caddy');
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
  const clients = new Map<Arm | 'on' | 'off', Awaited<ReturnType<typeof replayer>>>();
  const work = new Map<Arm, ReturnType<typeof stack>>();
  const timingSets: TimingSet[] = [];
  const proxyRecords: TimingProxyRecord[] = [];
  let overheadFailures = 0;
  let ownership: ReturnType<typeof claim> | undefined;
  let temporary: string | undefined;
  let phase = 'setup';
  let busyState = 'unclaimed';
  try {
    note(`Output directory ${out}`);
    const findForeign = await check(mode);
    await waitQuiet(findForeign, note, signal);
    signal.throwIfAborted();
    ownership = claim(out);
    busyState = 'held';
    if (docker(['ps', '-q'])) throw new Error('A container started before the diagnostic acquired HOST-BUSY');
    phase = 'image verification';
    verifyImages(mode);

    temporary = mkdtempSync(join(tmpdir(), 'fukulow-1367-diag-'));
    for (const file of proxyFiles) {
      const source = gitFile(`web/scripts/${file}`);
      writeFileSync(join(temporary, file), mode === 'timing' && file === proxyFiles[0] ?
        annotateTimingProxy(source.toString()) : source);
    }
    const proxyUrl = pathToFileURL(join(temporary, proxyFiles[0]));
    const { startStartupProxy } = await import(proxyUrl.href) as { startStartupProxy: StartProxy };
    const subnet = randomInt(128, 255);
    const block = randomInt(0, 255);
    const shuffle = shuffler(config.seed);
    if (mode === 'timing') {
      mkdirSync(caddyDir, { mode: 0o700 });
      const logPath = join(caddyDir, caddyLogFile);
      writeFileSync(logPath, '', { mode: 0o600, flag: 'wx' });
      for (const [i, timing] of (['on', 'off'] as const).entries()) {
        phase = `timing-${timing} setup`;
        ownership.assertOwned();
        const local = stack(`fukulow-1367-timing-${uid}-${timing}`, timing === 'on' ? { timing, logDir: caddyDir } : { timing },
          `10.${subnet}.${block + i}`, signal);
        projects.push(local);
        try {
          const client = await replayer(await local.start(), 'A', startStartupProxy, signal);
          clients.set(timing, client);
          phase = `timing-${timing} preflight`;
          await client.preflight(timing === 'on' ? { timing, logPath } : { timing });
        } catch (error) {
          signal.throwIfAborted();
          if (timing === 'on') throw error;
          overheadFailures++;
          note('Timing-off setup failed. Overhead pairs are unavailable.');
        }
      }
      phase = 'timing replay';
      const cases = timingPlan();
      for (let round = 0; round < config.warmups + config.samples; round++) {
        ownership.assertOwned();
        const warmup = round < config.warmups;
        if (round % 10 === 0) note(`${phase}, round ${round + 1}/${config.warmups + config.samples}`);
        for (const row of shuffle(cases)) {
          if (row.timing === 'off' && overheadFailures) continue;
          try {
            const requests = await clients.get(row.timing)!.replay(row, (records) => proxyRecords.push(...records));
            if (row.timing === 'off' && requests.some((request) => request.timing?.present !== false)) {
              throw new Error('Unexpected app timing header on off stack');
            }
            timingSets.push({ ...row, round, warmup, requests });
          } catch (error) {
            signal.throwIfAborted();
            if (row.timing === 'on') throw error;
            overheadFailures++;
            note('Timing-off replay failed. Overhead coverage is partial.');
          }
        }
      }
      signal.throwIfAborted();
      phase = 'complete';
      return;
    }

    phase = 'setup';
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
    errors.push(mode === 'timing' ? `Timing diagnostic failed during ${phase}` : `${phase}: ${String(error)}`);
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
    if (mode === 'timing') {
      let accessLog = '';
      try {
        accessLog = readFileSync(join(caddyDir, caddyLogFile), 'utf8');
      } catch {
        errors.push('Caddy access log unavailable');
      }
      const { records, invalidLines } = parseCaddyLog(accessLog);
      const rows = joinTiming(timingSets, proxyRecords, records);
      const data = timingReport(rows);
      if (data.unjoined) errors.push(`${data.unjoined} scored requests could not be joined`);
      if (data.observed !== data.expected) errors.push('Scored timing coverage is incomplete');
      if (invalidLines) errors.push(`${invalidLines} Caddy access-log lines failed the schema check`);
      const state = {
        label, status: errors.length ? 'INVALID' : 'complete', phase, busyState, errors, overheadFailures,
        image: config.timingImage, seed: config.seed, warmups: config.warmups, samples: config.samples,
      };
      writeFileSync(join(out, 'timing.jsonl'), rows.map((row) => JSON.stringify(row) + '\n').join(''));
      writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...state, ...data }, null, 2) + '\n');
      const header = [`# #1367 timing ${label}`, `Run ${state.status}. HOST-BUSY ${busyState}.`,
        ...errors.map((error) => `- ${error}`),
        ...(overheadFailures ? ['Overhead coverage is partial or unavailable.'] : [])].join('\n\n');
      writeFileSync(join(out, 'summary.md'), `${header}\n\n${timingMarkdown(data)}\n`);
    } else {
      const state = {
        label, status: errors.length ? 'stopped' : 'complete', phase, busyState, config, errors,
        projects: projects.map(({ project }) => project),
      };
      const data = report(samples, db);
      writeFileSync(join(out, 'summary.json'), JSON.stringify({ ...state, ...data }, null, 2) + '\n');
      const header = [`# #1367 C7 ${label}`, `Run ${state.status} at phase “${phase}”. HOST-BUSY ${busyState}.`,
        ...errors.map((error) => `- ${error}`)].join('\n\n');
      writeFileSync(join(out, 'summary.md'), `${header}\n\n${markdown(data)}\n`);
    }
    for (const error of errors) note(error);
    note(`Run ${errors.length ? mode === 'timing' ? 'INVALID' : 'stopped' : 'complete'}. HOST-BUSY ${busyState}.`);
    if (errors.length) process.exitCode = 1;
  }
}

try {
  const args = process.argv.slice(2);
  if (args.every((arg) => arg === '--check' || arg === '--timing') && new Set(args).size === args.length) {
    const mode = args.includes('--timing') ? 'timing' : 'replay';
    if (args.includes('--check')) {
      await check(mode);
      let cases = '36 fast sets, 28 paced sets, 10 DB batches';
      if (mode === 'timing') {
        const matrix = timingPlan();
        const on = matrix.filter(({ timing }) => timing === 'on').length;
        cases = `${on} timing cases and ${matrix.length - on} report-only off cases`;
      }
      console.log(`${label} | Dry check passed. ${cases}. No Docker calls.`);
    } else {
      await run(mode);
    }
  } else {
    throw new Error('Usage: waiter.sh [--timing] [--check]');
  }
} catch (error) {
  console.error(`${label} | ${String(error)}`);
  process.exitCode = 1;
}
