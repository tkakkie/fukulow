import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { outsideCheckout } from '../../harness-core/checkout.ts';
import { outcome } from '../../harness-core/stages.ts';
import { createChildRunner } from '../../slice5/child.ts';
import { partB } from '../../slice5/config.ts';
import { postgresImage } from '../../slice5/part-d.ts';
import { command, docker, startStack } from '../../slice5/stack.ts';
import { bootProblems, bootSnapshot, checkBootConditions, checkLauncherPreflight, hostPlacement,
  localHost, preflightHost, readDockerInfo, ubuntuHostProblems } from '../../slice5/ubuntu-host.ts';
import { launcherArtifacts, launcherClaim } from '../../slice5/ubuntu-options.ts';
import { composePlacement, verifyContainer, type Placement } from '../../slice5/ubuntu-placement.ts';
import { arms, classification, runOrder, rustArms, u2Harness, workload, type Mode, type ProbeArm } from './config.ts';
import { dbOptions } from './database.ts';
import { buildImages, checkPatches, checkRustPatches, imageSpec, inspectProbeImage, pinnedK6, withPinnedStacks } from './images.ts';
import { rustComparison, rustMarkdown } from './rust-comparison.ts';
import { checkFixture, runWindow, type Save } from './window.ts';

const usage = `DIAGNOSTIC #515 send probes. From the repository root:
  node load/sql-probes/515-send/run.ts --check-patches
  node load/sql-probes/515-send/run.ts --build
  node load/sql-probes/515-send/run.ts (--rehearsal | --probe) --out OUT --chain-dir CHAIN
Use the #796 Ubuntu launcher for rehearsal and probe jobs. See load/sql-probes/515-send/README.md.`;

const expectedNode = () => `v${readFileSync('.node-version', 'utf8').trim()}`;

async function runProbes(mode: Mode, p1Rust: boolean, out: string, chain: string, children: ReturnType<typeof createChildRunner>) {
  const selected: readonly ProbeArm[] = p1Rust ? rustArms : arms;
  const order = runOrder(selected);
  const launch = launcherArtifacts(launcherClaim(process.env), chain);
  const project = `515-send-${randomUUID().slice(0, 8)}`;
  const saveTo = (dir: string): Save => (file, value) => writeFileSync(join(dir, file),
    JSON.stringify({ ...value, classification, mode, evidence: false }, null, 2) + '\n');
  mkdirSync(out, { mode: 0o700 });
  const save = saveTo(out);
  const saveComparison = (result: Parameters<typeof rustMarkdown>[0]) => {
    save('comparison.json', result);
    writeFileSync(join(out, 'comparison.md'), rustMarkdown(result));
  };
  const summaries: Awaited<ReturnType<typeof runWindow>>[] = [];
  const placement: Placement[] = [], complete: string[] = [];
  const verify: Parameters<typeof startStack>[0]['ubuntu'] = { placement: composePlacement, verify: (name, role) =>
    verifyContainer(name, role, entry => {
      placement.push(entry);
      save('placement.json', { containers: placement });
    }) };
  const startedAt = performance.now();
  let sampling = false, active = 'initialization', failure: string | undefined;
  const markStart = () => { sampling = true; };

  try {
    checkLauncherPreflight(launch);
    const info = readDockerInfo();
    preflightHost(info, out);
    const boot = bootSnapshot(), host = localHost(out), masks = hostPlacement();
    const problems = [...bootProblems(boot), ...ubuntuHostProblems(host), ...(masks.problem ? [masks.problem] : [])];
    if (problems.length) throw new Error(problems.join(', '));
    save('host-before.json', { host, boot, masks, conditions: checkBootConditions() });
    await (p1Rust ? checkRustPatches() : checkPatches());

    await withPinnedStacks(selected, async sourceFor => {
      const apps = new Map(selected.map(arm => {
        const spec = imageSpec(arm);
        return [arm, { ...spec, id: inspectProbeImage(spec) }] as const;
      }));
      const dbPin = postgresImage(sourceFor('B'));
      if (selected.slice(1).some(arm => postgresImage(sourceFor(arm)) !== dbPin))
        throw new Error('Pinned PostgreSQL images differ between arms');
      const dbImage = docker('image', 'inspect', '--format', '{{.Id}}', dbPin);
      const k6 = pinnedK6();
      const k6Image = docker('image', 'inspect', '--format', '{{.Id}}', k6);
      save('metadata.json', { harnessCommit: command('git', ['rev-parse', 'HEAD']), u2Harness, launcherSession: launch.session,
        plan: workload(mode), order, apps: Object.fromEntries(apps), ...(p1Rust && { p1Rust }),
        postgres: { pin: dbPin, image: dbImage, options: dbOptions }, k6: { pin: k6, image: k6Image } });

      let match: Parameters<typeof checkFixture>[0];
      for (const { body, arm } of order) {
        children.check();
        active = `${body}-${arm}`;
        console.log(`${classification} ${mode} ${active}`);
        const dir = join(out, active);
        mkdirSync(dir);
        const privateDir = mkdtempSync(join(tmpdir(), '515-send-client-'));
        const image = apps.get(arm)!.id;
        try {
          const stack = await startStack({ id: active, project, source: sourceFor(arm), image,
            privateDir, burst: partB.sendBurst, refill: partB.sendRefillPerSecond, ubuntu: verify, dbOptions });
          try {
            const runningImage = (name: string) => docker('inspect', '--format', '{{.Image}}', name);
            if (runningImage(stack.app) !== image || runningImage(stack.db) !== dbImage)
              throw new Error('Running stack image IDs differ from the pins');
            const name = `${project}-${active.toLowerCase()}`;
            const summary = await runWindow({ arm, body, mode, p1Rust, save: saveTo(dir), names: { warm: `${name}-warm`, measured: `${name}-measured` },
              client: { dir: privateDir, out: dir, stack, image: k6, run: children.run, verify: verify.verify },
              checkFixture: identity => { checkFixture(match, identity); match ??= identity; },
              checkActive: children.check, onStart: markStart });
            if (p1Rust) summaries.push(summary);
          } finally { stack.down(); }
        } finally { rmSync(privateDir, { recursive: true, force: true }); }
        complete.push(active);
      }
    });

    children.check();
    active = 'host-after';
    const bootAfter = bootSnapshot(), hostAfter = localHost(out), masksAfter = hostPlacement();
    save('host-after.json', { boot: bootAfter, host: hostAfter, masks: masksAfter });
    const afterProblems = [...bootProblems(boot, bootAfter), ...ubuntuHostProblems(hostAfter),
      ...(masksAfter.problem ? [masksAfter.problem] : [])];
    if (afterProblems.length) throw new Error(afterProblems.join(', '));
    if (p1Rust) {
      children.check();
      active = 'comparison';
      saveComparison(rustComparison(summaries));
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`${classification} ${active} failed: ${failure}`);
    if (p1Rust) saveComparison({ validity: 'INVALID', reason: `${active}: ${failure}` });
  } finally {
    const interrupted = Boolean(children.interruption());
    // An interruption after the comparison was written still invalidates it.
    if (p1Rust && interrupted && !failure) saveComparison({ validity: 'INVALID', reason: `${active}: interrupted` });
    save('status.json', { active, complete, sampling, failure, elapsedSeconds: (performance.now() - startedAt) / 1000,
      outcome: outcome({ failed: Boolean(failure), interrupted, sampling }),
      ...(p1Rust && { validity: interrupted || failure ? 'INVALID' : 'VALID' }) });
    if (interrupted || failure) process.exitCode = 1;
  }
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean' }, 'check-patches': { type: 'boolean' },
    build: { type: 'boolean' }, rehearsal: { type: 'boolean' }, probe: { type: 'boolean' }, out: { type: 'string' },
    'chain-dir': { type: 'string' }, 'p1-rust': { type: 'boolean' } } });
  const p1Rust = values['p1-rust'] ?? false;
  if (values.help) {
    console.log(p1Rust ? usage + '\nUse --p1-rust with each action to select the B/S/R P1 and P2 probes.' : usage);
    return;
  }
  if ([values['check-patches'], values.build, values.rehearsal, values.probe].filter(Boolean).length !== 1) throw new Error(usage);
  if (values['check-patches']) {
    await (p1Rust ? checkRustPatches() : checkPatches());
    console.log(`${classification} ${p1Rust ? 'B, S and R' : 'both'} patches apply to their pinned revisions`);
    return;
  }
  if (platform() !== 'linux' || process.version !== expectedNode()) throw new Error(`Use Ubuntu and Node ${expectedNode()}`);
  const children = createChildRunner({ spawn, docker, setTimeout, clearTimeout });
  process.on('SIGINT', () => children.stop('interrupted'));
  process.on('SIGTERM', () => children.stop('interrupted'));
  if (values.build) return buildImages(children.run, p1Rust ? rustArms : arms);

  const out = values.out, chain = values['chain-dir'];
  if (!out || !outsideCheckout(out, resolve('.')) || !chain || !isAbsolute(chain))
    throw new Error('Use an absolute fresh --out outside the checkout and an absolute launcher --chain-dir');
  return runProbes(values.rehearsal ? 'rehearsal' : 'probe', p1Rust, out, chain, children);
}

if (import.meta.main) await main().catch(error => {
  console.error(`${classification} ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
