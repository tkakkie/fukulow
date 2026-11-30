import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { outsideCheckout } from '../../harness-core/checkout.ts';
import { outcome } from '../../harness-core/stages.ts';
import { createChildRunner } from '../../slice5/child.ts';
import { partB, type Arm } from '../../slice5/config.ts';
import { postgresImage } from '../../slice5/part-d.ts';
import { command, docker, startStack } from '../../slice5/stack.ts';
import { bootProblems, bootSnapshot, checkBootConditions, checkLauncherPreflight, hostPlacement,
  localHost, preflightHost, readDockerInfo, ubuntuHostProblems } from '../../slice5/ubuntu-host.ts';
import { launcherArtifacts, launcherClaim } from '../../slice5/ubuntu-options.ts';
import { composePlacement, verifyContainer, type Placement } from '../../slice5/ubuntu-placement.ts';
import { arms, classification, u2Harness, workload, type Body, type Mode } from './config.ts';
import { dbOptions } from './database.ts';
import { buildImages, checkPatches, imageSpec, inspectProbeImage, pinnedK6, withPinnedStacks } from './images.ts';
import { checkFixture, runWindow, type Save } from './window.ts';

const usage = `DIAGNOSTIC #515 send probes. From the repository root:
  node load/sql-probes/515-send/run.ts --check-patches
  node load/sql-probes/515-send/run.ts --build
  node load/sql-probes/515-send/run.ts (--rehearsal | --probe) --out OUT --chain-dir CHAIN
Use the #796 Ubuntu launcher for rehearsal and probe jobs. See load/sql-probes/515-send/README.md.`;

const expectedNode = () => `v${readFileSync('.node-version', 'utf8').trim()}`;
const bodyOrder: readonly Body[] = ['original', 'control', 'short'];

async function runProbes(mode: Mode, out: string, chain: string, children: ReturnType<typeof createChildRunner>) {
  const launch = launcherArtifacts(launcherClaim(process.env), chain);
  const project = `515-send-${randomUUID().slice(0, 8)}`;
  const saveTo = (dir: string): Save => (file, value) => writeFileSync(join(dir, file),
    JSON.stringify({ ...value, classification, mode, evidence: false }, null, 2) + '\n');
  mkdirSync(out, { mode: 0o700 });
  const save = saveTo(out);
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
    await checkPatches();

    await withPinnedStacks(async sources => {
      const app = (arm: Arm) => {
        const spec = imageSpec(arm);
        return { ...spec, id: inspectProbeImage(spec) };
      };
      const apps = { B: app('B'), A: app('A') };
      const dbPin = postgresImage(sources.B);
      if (postgresImage(sources.A) !== dbPin) throw new Error('Pinned PostgreSQL images differ between arms');
      const dbImage = docker('image', 'inspect', '--format', '{{.Id}}', dbPin);
      const k6 = pinnedK6();
      const k6Image = docker('image', 'inspect', '--format', '{{.Id}}', k6);
      save('metadata.json', { harnessCommit: command('git', ['rev-parse', 'HEAD']), u2Harness, launcherSession: launch.session,
        plan: workload(mode), order: bodyOrder.flatMap(body => arms.map(arm => ({ arm, body }))), apps,
        postgres: { pin: dbPin, image: dbImage, options: dbOptions }, k6: { pin: k6, image: k6Image } });

      let match: Parameters<typeof checkFixture>[0];
      for (const body of bodyOrder) {
        for (const arm of arms) {
          children.check();
          active = `${body}-${arm}`;
          console.log(`${classification} ${mode} ${active}`);
          const dir = join(out, active);
          mkdirSync(dir);
          const privateDir = mkdtempSync(join(tmpdir(), '515-send-client-'));
          try {
            const stack = await startStack({ arm, id: active, project, source: sources[arm], image: apps[arm].id,
              privateDir, burst: partB.sendBurst, refill: partB.sendRefillPerSecond, ubuntu: verify, dbOptions });
            try {
              const runningImage = (name: string) => docker('inspect', '--format', '{{.Image}}', name);
              if (runningImage(stack.app) !== apps[arm].id || runningImage(stack.db) !== dbImage)
                throw new Error('Running stack image IDs differ from the pins');
              const name = `${project}-${active.toLowerCase()}`;
              await runWindow({ arm, body, mode, save: saveTo(dir), names: { warm: `${name}-warm`, measured: `${name}-measured` },
                client: { dir: privateDir, out: dir, stack, image: k6, run: children.run, verify: verify.verify },
                checkFixture: identity => { checkFixture(match, identity); match ??= identity; },
                checkActive: children.check, onStart: markStart });
            } finally { stack.down(); }
          } finally { rmSync(privateDir, { recursive: true, force: true }); }
          complete.push(active);
        }
      }
    });

    children.check();
    active = 'host-after';
    const bootAfter = bootSnapshot(), hostAfter = localHost(out), masksAfter = hostPlacement();
    save('host-after.json', { boot: bootAfter, host: hostAfter, masks: masksAfter });
    const afterProblems = [...bootProblems(boot, bootAfter), ...ubuntuHostProblems(hostAfter),
      ...(masksAfter.problem ? [masksAfter.problem] : [])];
    if (afterProblems.length) throw new Error(afterProblems.join(', '));
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`${classification} ${active} failed: ${failure}`);
  } finally {
    const interrupted = Boolean(children.interruption());
    save('status.json', { active, complete, sampling, failure, elapsedSeconds: (performance.now() - startedAt) / 1000,
      outcome: outcome({ failed: Boolean(failure), interrupted, sampling }) });
    if (interrupted || failure) process.exitCode = 1;
  }
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean' }, 'check-patches': { type: 'boolean' },
    build: { type: 'boolean' }, rehearsal: { type: 'boolean' }, probe: { type: 'boolean' }, out: { type: 'string' },
    'chain-dir': { type: 'string' } } });
  if (values.help) { console.log(usage); return; }
  if ([values['check-patches'], values.build, values.rehearsal, values.probe].filter(Boolean).length !== 1) throw new Error(usage);
  if (values['check-patches']) {
    await checkPatches();
    console.log(`${classification} both patches apply to their pinned revisions`);
    return;
  }
  if (platform() !== 'linux' || process.version !== expectedNode()) throw new Error(`Use Ubuntu and Node ${expectedNode()}`);
  const children = createChildRunner({ spawn, docker, setTimeout, clearTimeout });
  process.on('SIGINT', () => children.stop('interrupted'));
  process.on('SIGTERM', () => children.stop('interrupted'));
  if (values.build) return buildImages(children.run);

  const out = values.out, chain = values['chain-dir'];
  if (!out || !outsideCheckout(out, resolve('.')) || !chain || !isAbsolute(chain))
    throw new Error('Use an absolute fresh --out outside the checkout and an absolute launcher --chain-dir');
  return runProbes(values.rehearsal ? 'rehearsal' : 'probe', out, chain, children);
}

if (import.meta.main) await main().catch(error => {
  console.error(`${classification} ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
