import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { outsideCheckout } from '../harness-core/checkout.ts';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { createBrowserOutput } from '../startup-1367-diag/browser-host.ts';
import { bounded } from '../startup-1367-diag/browser-deadline.ts';
import { browserHost } from './browser-driver.ts';
import { measureBlock } from './block.ts';
import { readBlockEvidence } from './evidence.ts';
import { host } from './host.ts';
import { readKit } from './kit.ts';
import { args, readGo } from './options.ts';
import { appCommit, label, plan, seed } from './plan.ts';
import { root } from './process.ts';
import { stack, workloadLabel } from './stack.ts';
import { verdict } from './verdict.ts';
import { artifactHashes } from './seal.ts';

if (import.meta.main) {
  const { mode, kit, out, goFile } = args(process.argv.slice(2));
  const go = readGo(goFile, mode);
  if (process.platform !== 'linux' || process.versions.node !== readFileSync(join(root, '.node-version'), 'utf8').trim() ||
      !outsideCheckout(kit, root) || !outsideCheckout(out, root)) throw new Error('Use the pinned Node version on Ubuntu with external kit/output');
  const owner = process.env.NOTIFY413_SCOPE;
  if (owner !== `notify413-${mode}` || sha256(readFileSync(goFile)) !== process.env.NOTIFY413_GO_SHA256) throw new Error('Run from the generated #413 launcher queue');
  const designation = mode === 'formal' ? 'FORMAL' : label;
  console.log(designation);
  createBrowserOutput(out);
  const stop = new AbortController();
  const interrupt = () => stop.abort(new Error('Interrupted'));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of signals) process.on(signal, interrupt);
  const projects = new Set<string>();
  const problems: string[] = [];
  const provenance = join(out, 'provenance.jsonl');
  const raw = join(out, 'raw.jsonl');
  const add = (file: string, content: object) => appendFileSync(file, JSON.stringify(content) + '\n');
  const record = (row: object) => add(provenance, row);
  writeFileSync(raw, '', { flag: 'wx' });
  record({ issue: 413, mode, designation, seed, appCommit, go, plan: plan(mode) });
  let boundary: Awaited<ReturnType<typeof host>> | undefined;
  let chromium: Awaited<ReturnType<typeof browserHost>> | undefined;
  let phase = 'preflight';
  let unconfirmed = false;
  try {
    const pin = readKit(kit);
    record({ pin, node: process.versions.node });
    boundary = await host(`${workloadLabel}=${owner}`, projects, out, stop.signal, record);
    boundary.snapshot();
    phase = 'Chromium setup';
    unconfirmed = true;
    const setup = AbortSignal.any([stop.signal, AbortSignal.timeout(60_000)]);
    chromium = await bounded(browserHost(out, owner, async error => {
      stop.abort(error);
    }), setup);
    unconfirmed = false;
    await bounded(chromium.affinity('after-launch'), setup);
    record({ chromium: chromium.browser.version() });
    for (const block of plan(mode)) {
      phase = `${block.cell}/${block.ordinal} ${block.arm}`;
      console.log(phase);
      const dir = join(out, `${block.cell}-${block.ordinal}-${block.arm.toLowerCase()}`);
      mkdirSync(dir);
      const project = `notify413-${boundary.claim.session.slice(0, 8)}-${block.cell}-${block.ordinal}`;
      const runtime = stack(kit, dir, pin.image, project, `${workloadLabel}=${owner}`,
        row => record({ block, ...row }));
      boundary.guard();
      projects.add(project);
      try {
        const evidence = await measureBlock({ block, stack: runtime, kit, owner, chromium,
          signal: stop.signal, guard: boundary.guard, record: row => add(join(dir, 'writer.jsonl'), row),
          recordSetupFailure: pageSetupFailure => add(raw, { block, pageSetupFailure }) });
        add(raw, evidence);
        if (evidence.crashes || evidence.problems.length || evidence.onSchedule * 100 < evidence.planned * 99) {
          throw new Error('Block invalid');
        }
      } finally {
        runtime.close();
        projects.delete(project);
      }
    }
    phase = 'final host checks';
    boundary.snapshot();
  } catch (error) {
    problems.push(`${phase}: ${error instanceof Error ? error.message : 'unexpected failure'}`);
  } finally {
    try {
      if (chromium) await bounded(chromium.close(), AbortSignal.timeout(20_000));
    } catch { unconfirmed = true; }
    if (unconfirmed || projects.size) {
      problems.push('Cleanup unconfirmed');
      if (boundary) {
        const fd = openSync(boundary.claim.marker, 'r+');
        try {
          if (readFileSync(fd, 'utf8') === boundary.lock) writeFileSync(fd, 'Notify #413 cleanup unconfirmed\n');
        } finally { closeSync(fd); }
      }
    }
    for (const signal of signals) process.off(signal, interrupt);
  }
  const data = readFileSync(raw, 'utf8');
  const rawSha256 = sha256(data);
  const blocks = readBlockEvidence(data, rawSha256);
  const result = verdict(mode, blocks, problems);
  record({ problems });
  const seal = { mode, designation, session: boundary?.claim.session, rawSha256,
    provenanceSha256: sha256(readFileSync(provenance)), artifacts: artifactHashes(out) };
  writeFileSync(join(out, 'report.json'), JSON.stringify({ designation, provisional: true, ...result }, null, 2) + '\n');
  writeFileSync(join(out, 'seal.json'), JSON.stringify(seal, null, 2) + '\n');
  console.log(`${designation} | provisional ${result.status}`);
  if (result.status !== 'PASS') process.exitCode = 1;
}
