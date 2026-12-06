import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { walInputs } from '../../diag-621/wal/wal-inputs.ts';
import { rebuildMaintenanceIndex } from '../../diag-621/wal/wal-rebuild.ts';
import { walReporter } from '../../diag-621/wal/wal-summary.ts';
import { checkW1 } from '../../diag-621/wal/wal-w1.ts';
import { walDryRun, walFlags, walOptions, walOrder } from '../../diag-621/wal/wal-options.ts';
import { outsideCheckout } from '../../harness-core/checkout.ts';
import { outcome } from '../../harness-core/stages.ts';
import { createChildRunner } from '../../slice5/child.ts';
import { partB } from '../../slice5/config.ts';
import { postgresImage } from '../../slice5/part-d.ts';
import { command, docker, sleep, startStack } from '../../slice5/stack.ts';
import { bootProblems, bootSnapshot, checkBootConditions, checkLauncherPreflight, hostPlacement,
  localHost, preflightHost, readDockerInfo, ubuntuHostProblems } from '../../slice5/ubuntu-host.ts';
import { launcherArtifacts, launcherClaim } from '../../slice5/ubuntu-options.ts';
import { composePlacement, verifyContainer, type Placement } from '../../slice5/ubuntu-placement.ts';
import { arms, classification, probeRevisions, runOrder, rustArms, u2Harness, workload, type Mode, type ProbeArm } from './config.ts';
import { dbOptions } from './database.ts';
import { buildImages, checkPatches, checkRustPatches, checkWalPatch, imageSpec, inspectProbeImage, pinnedK6, withArchive, withPinnedStacks } from './images.ts';
import { repeatDbOptions } from './p2-db.ts';
import { startHostSampler } from './p2-host.ts';
import { p2Label, p2Order, requireRepeatTerms, runWindows } from './p2-repeat.ts';
import { finalizeRepeat } from './p2-finalize.ts';
import { repeatComparison, writeRepeatReport } from './p2-report.ts';
import { repeatWindow } from './p2-window.ts';
import { rustComparison, rustMarkdown } from './rust-comparison.ts';
import { checkFixture, runWindow, type Save } from './window.ts';

const usage = `DIAGNOSTIC #515 send probes. From the repository root:
  node load/sql-probes/515-send/run.ts --check-patches
  node load/sql-probes/515-send/run.ts --build
  node load/sql-probes/515-send/run.ts (--rehearsal | --probe) --out OUT --chain-dir CHAIN
Select --p1-rust for the B/S/R probes or --p2-repeat for Stage 1 P2 short.
  node load/sql-probes/515-send/run.ts --p2-repeat --finalize (--rehearsal | --probe) --out OUT --chain-dir CHAIN
  node load/sql-probes/515-send/run.ts --wal-breakdown --dry-run
Select --wal-breakdown for #621 R-only WAL attribution. Optional --without-maintenance --w1-fixture DIR
adds a paired arm and W1 EXPLAIN. Optional --rebuild-index DUMP adds a fixture index rebuild.
  node load/sql-probes/515-send/run.ts --wal-breakdown --rebuild-only --rebuild-index DUMP [--rehearsal]
The isolated rebuild defaults to probe mode. Use --out and --chain-dir or set FUKULOW_621_OUT and FUKULOW_621_CHAIN_DIR in the job.
Use the #796 Ubuntu launcher for rehearsal and probe jobs. See load/sql-probes/515-send/README.md.`;

const expectedNode = () => `v${readFileSync('.node-version', 'utf8').trim()}`;

async function runProbes(mode: Mode, p1Rust: boolean, p2Repeat: boolean, out: string, chain: string,
  children: ReturnType<typeof createChildRunner>, wal: ReturnType<typeof walOptions>, maxIoWaitPercent?: number) {
  const label = p2Repeat ? p2Label : classification;
  const selected: readonly ProbeArm[] = wal.breakdown ? ['R'] : p1Rust || p2Repeat ? rustArms : arms;
  const walPlan = wal.breakdown && !wal.rebuildOnly ? walOrder(wal.withoutMaintenance) : undefined;
  const order = wal.rebuildOnly ? [] : walPlan ?? (p2Repeat ? p2Order
    : runOrder(selected).map(w => ({ ...w, id: `${w.body}-${w.arm}` })));
  const reportWal = walPlan && walReporter(walPlan);
  const options = p2Repeat ? [...dbOptions, ...repeatDbOptions] : dbOptions;
  const launch = launcherArtifacts(launcherClaim(process.env), chain);
  const project = `515-send-${randomUUID().slice(0, 8)}`;
  const saveTo = (dir: string): Save => (file, value) => writeFileSync(join(dir, file),
    JSON.stringify({ ...value, classification: label, mode, evidence: false }, null, 2) + '\n');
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
  let sampling = false, active = 'initialization', failure: string | undefined, rebuildFailure: string | undefined;
  const markStart = () => { sampling = true; };
  const checkActive = () => {
    children.check();
    if ((p2Repeat || wal.rebuildOnly) && launcherClaim(process.env).session !== launch.session) throw new Error('Launcher claim changed');
  };
  const runRebuild = async (dump: NonNullable<Awaited<ReturnType<typeof walInputs>>['rebuild']>, image: string) => {
    active = 'maintenance index rebuild';
    checkActive();
    rebuildFailure = await rebuildMaintenanceIndex({ dump, image, verify: verify.verify, checkActive, run: children.run },
      { out, markStart, save });
    if (!rebuildFailure) complete.push(active);
  };

  try {
    checkLauncherPreflight(launch);
    const info = readDockerInfo();
    preflightHost(info, out);
    const boot = bootSnapshot(), host = localHost(out), masks = hostPlacement();
    const problems = [...bootProblems(boot), ...ubuntuHostProblems(host), ...(masks.problem ? [masks.problem] : [])];
    if (problems.length) throw new Error(problems.join(', '));
    save('host-before.json', { host, boot, masks, conditions: checkBootConditions() });
    if (!wal.rebuildOnly) await (wal.breakdown ? checkWalPatch() : p1Rust || p2Repeat ? checkRustPatches() : checkPatches());

    const { rebuild, w1 } = await walInputs(wal);
    if (wal.rebuildOnly) {
      if (!rebuild) throw new Error('--rebuild-only requires --rebuild-index');
      const revision = probeRevisions.R;
      const pin = await withArchive(revision, ['load/compose.yml'], source => postgresImage(source));
      const image = docker('image', 'inspect', '--format', '{{.Id}}', pin);
      save('metadata.json', { harnessCommit: command('git', ['rev-parse', 'HEAD']),
        launcherSession: launch.session, launcherJob: launch.job,
        wal: { breakdown: true, rebuildOnly: true, rebuildFixture: rebuild.identity },
        postgres: { pin, image, sourceRevision: revision } });
      await runRebuild(rebuild, image);
    } else await withPinnedStacks(selected, async sourceFor => {
      const apps = new Map(selected.map(arm => {
        const spec = imageSpec(arm);
        return [arm, { ...spec, id: inspectProbeImage(spec) }] as const;
      }));
      const dbPin = postgresImage(sourceFor(wal.breakdown ? 'R' : 'B'));
      if (selected.slice(1).some(arm => postgresImage(sourceFor(arm)) !== dbPin))
        throw new Error('Pinned PostgreSQL images differ between arms');
      const dbImage = docker('image', 'inspect', '--format', '{{.Id}}', dbPin);
      const k6 = pinnedK6();
      const k6Image = docker('image', 'inspect', '--format', '{{.Id}}', k6);
      save('metadata.json', { harnessCommit: command('git', ['rev-parse', 'HEAD']), u2Harness, launcherSession: launch.session, launcherJob: launch.job,
        plan: workload(mode), order, apps: Object.fromEntries(apps), ...(p1Rust && { p1Rust }),
        ...(p2Repeat && { p2Repeat, maxIoWaitPercent: maxIoWaitPercent ?? null }), ...(wal.breakdown && { wal: { breakdown: true,
          withoutMaintenance: wal.withoutMaintenance, w1Fixture: w1 && { dump: w1.dump.identity, caseFile: w1.caseFile },
          rebuildFixture: rebuild && rebuild.identity } }),
        postgres: { pin: dbPin, image: dbImage, options }, k6: { pin: k6, image: k6Image } });

      let match: Parameters<typeof checkFixture>[0], termReference: readonly string[] | undefined;
      const hostSampler = p2Repeat ? await startHostSampler(join(out, 'host-io.jsonl')) : undefined;
      try {
        if (hostSampler) save('host-io-start.json', { at: hostSampler.at });
        await runWindows(order, async window => {
          const { body, arm, id } = window;
          active = id;
          checkActive();
          hostSampler?.check();
          console.log(`${label} ${mode} ${active}`);
          const dir = join(out, active);
          mkdirSync(dir);
          const saveWindow = saveTo(dir);
          const privateDir = mkdtempSync(join(tmpdir(), '515-send-client-'));
          const image = apps.get(arm)!.id;
          try {
            if (p2Repeat) saveWindow('stack-start.json', { at: new Date().toISOString() });
            const stack = await startStack({ id: active, project, source: sourceFor(arm), image,
              privateDir, burst: partB.sendBurst, refill: partB.sendRefillPerSecond, ubuntu: verify, dbOptions: options });
            try {
              const runningImage = (name: string) => docker('inspect', '--format', '{{.Image}}', name);
              if (runningImage(stack.app) !== image || runningImage(stack.db) !== dbImage)
                throw new Error('Running stack image IDs differ from the pins');
              const cgroup = (container: string) => {
                const path = placement.find(entry => entry.name === container)?.cgroup;
                if (!path) throw new Error('Missing verified container cgroup for P2 schedstat');
                return path;
              };
              const repeat = p2Repeat ? repeatWindow(id, stack, saveWindow,
                { app: cgroup(stack.app), postgres: cgroup(stack.db) }, mode === 'rehearsal', maxIoWaitPercent) : undefined;
              const name = `${project}-${active.toLowerCase()}`;
              const walBreakdown = wal.breakdown ? { withoutMaintenance: window.withoutMaintenance ?? false } : undefined;
              const summary = await runWindow({ arm, body, mode, p1Rust, repeat, save: saveWindow,
                walBreakdown,
                names: { warm: `${name}-warm`, measured: `${name}-measured` },
                client: { dir: privateDir, out: dir, stack, image: k6, run: children.run, verify: verify.verify },
                checkFixture: identity => { checkFixture(match, identity); match ??= identity; },
                checkActive, onStart: markStart });
              if (repeat) {
                verify.verify(stack.app, 'server');
                verify.verify(stack.db, 'server');
                checkActive();
              }
              return summary;
            } finally { stack.down(); }
          } finally { rmSync(privateDir, { recursive: true, force: true }); }
        }, ({ id }, summary) => {
          if (p2Repeat) termReference = requireRepeatTerms(termReference, summary);
          reportWal?.record(id, summary);
          if (p1Rust || p2Repeat) summaries.push(summary);
          complete.push(id);
        });
        // Keep one full host sample after the final stack has drained and been removed.
        if (hostSampler) await sleep(1100);
      } finally { await hostSampler?.stop(); }

      const restore = { image: dbImage, verify: verify.verify, checkActive, run: children.run };
      if (w1) {
        active = 'W1 EXPLAIN';
        checkActive();
        save('w1-explain.json', await checkW1(w1, restore));
        complete.push(active);
      }
      if (rebuild) {
        await runRebuild(rebuild, dbImage);
        if (rebuildFailure) throw new Error(rebuildFailure);
      }
    });

    if (wal.rebuildOnly) checkActive();
    else children.check();
    active = 'host-after';
    const bootAfter = bootSnapshot(), hostAfter = localHost(out), masksAfter = hostPlacement();
    save('host-after.json', { boot: bootAfter, host: hostAfter, masks: masksAfter });
    const afterProblems = [...bootProblems(boot, bootAfter), ...ubuntuHostProblems(hostAfter),
      ...(masksAfter.problem ? [masksAfter.problem] : [])];
    if (afterProblems.length) throw new Error([...afterProblems, ...(rebuildFailure ? [rebuildFailure] : [])].join(', '));
    if (rebuildFailure) {
      active = 'maintenance index rebuild';
      throw new Error(rebuildFailure);
    }
    if (p2Repeat) {
      checkActive();
      active = 'comparison';
      repeatComparison(summaries);
    }
    if (p1Rust) {
      children.check();
      active = 'comparison';
      saveComparison(rustComparison(summaries));
    }
    if (reportWal) {
      active = 'WAL summary';
      save('wal-summary.json', reportWal.summary());
    }
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    console.error(`${label} ${active} failed: ${failure}`);
    if (p1Rust) saveComparison({ validity: 'INVALID', reason: `${active}: ${failure}` });
  } finally {
    const interrupted = Boolean(children.interruption());
    // An interruption after the comparison was written still invalidates it.
    if (p2Repeat && (interrupted || failure)) writeRepeatReport(out, mode, {
      validity: 'INVALID', reason: `${active}: ${failure ?? 'interrupted'}`,
    });
    if (p1Rust && interrupted && !failure) saveComparison({ validity: 'INVALID', reason: `${active}: interrupted` });
    save('status.json', { active, complete, sampling, failure, elapsedSeconds: (performance.now() - startedAt) / 1000,
      outcome: outcome({ failed: Boolean(failure), interrupted, sampling }),
      ...((p1Rust || wal.breakdown) && { validity: interrupted || failure ? 'INVALID' : 'VALID' }),
      ...(p2Repeat && { validity: interrupted || failure ? 'INVALID' : 'PENDING_LAUNCHER' }) });
    if (interrupted || failure) process.exitCode = 1;
  }
}

async function main() {
  const { values } = parseArgs({ options: { help: { type: 'boolean' }, 'check-patches': { type: 'boolean' },
    build: { type: 'boolean' }, rehearsal: { type: 'boolean' }, probe: { type: 'boolean' }, out: { type: 'string' },
    'chain-dir': { type: 'string' }, 'p1-rust': { type: 'boolean' }, 'p2-repeat': { type: 'boolean' },
    finalize: { type: 'boolean' }, 'max-io-wait-percent': { type: 'string' }, ...walFlags } });
  const p1Rust = values['p1-rust'] ?? false, p2Repeat = values['p2-repeat'] ?? false;
  if (values.help) { console.log(usage); return; }
  const wal = walOptions(values);
  if ([p1Rust, p2Repeat, wal.breakdown].filter(Boolean).length > 1) throw new Error('Select only one probe variant');
  if (wal.dryRun) {
    if (values['check-patches'] || values.build || values.rehearsal || values.probe || values.finalize || values['max-io-wait-percent'])
      throw new Error('--dry-run previews the plan without an execution mode');
    console.log(JSON.stringify(walDryRun(wal), null, 2));
    return;
  }
  const defaultRebuildProbe = wal.rebuildOnly && !values['check-patches'] && !values.build && !values.rehearsal && !values.probe;
  const probe = values.probe || defaultRebuildProbe;
  if ([values['check-patches'], values.build, values.rehearsal, probe].filter(Boolean).length !== 1) throw new Error(usage);
  const job = values.rehearsal || probe;
  if (!job && (wal.withoutMaintenance || wal.rebuildFixture))
    throw new Error('Index options require a rehearsal or probe');
  if (values.finalize && (!p2Repeat || !job)) throw new Error('--finalize requires --p2-repeat and a mode');
  const ioWait = values['max-io-wait-percent'];
  const maxIoWaitPercent = ioWait === undefined ? undefined : Number(ioWait);
  if (maxIoWaitPercent !== undefined && (!p2Repeat || !job || values.finalize || !ioWait?.trim() ||
      !Number.isFinite(maxIoWaitPercent) || maxIoWaitPercent < 0 || maxIoWaitPercent > 100))
    throw new Error('Use --max-io-wait-percent only for P2 repeat jobs, with a percentage from 0 to 100');
  const rust = p1Rust || p2Repeat;
  if (values['check-patches']) {
    await (wal.breakdown ? checkWalPatch() : rust ? checkRustPatches() : checkPatches());
    console.log(`${classification} ${wal.breakdown ? 'R patch applies to its pinned revision' :
      rust ? 'B, S and R patches apply to their pinned revisions' : 'both patches apply to their pinned revisions'}`);
    return;
  }
  const out = values.out ?? (wal.rebuildOnly ? process.env.FUKULOW_621_OUT : undefined);
  const chain = values['chain-dir'] ?? (wal.rebuildOnly ? process.env.FUKULOW_621_CHAIN_DIR : undefined);
  const mode = values.rehearsal ? 'rehearsal' : 'probe';
  if (job && (!out || !outsideCheckout(out, resolve('.')) || !chain || !isAbsolute(chain)))
    throw new Error('Use an absolute fresh --out outside the checkout and an absolute launcher --chain-dir');
  if (values.finalize) {
    if (!finalizeRepeat(out!, chain!, mode)) process.exitCode = 1;
    return;
  }
  if (platform() !== 'linux' || process.version !== expectedNode()) throw new Error(`Use Ubuntu and Node ${expectedNode()}`);
  const children = createChildRunner({ spawn, docker, setTimeout, clearTimeout });
  process.on('SIGINT', () => children.stop('interrupted'));
  process.on('SIGTERM', () => children.stop('interrupted'));
  if (values.build) return buildImages(children.run, wal.breakdown ? ['R'] : rust ? rustArms : arms);
  return runProbes(mode, p1Rust, p2Repeat, out!, chain!, children, wal, maxIoWaitPercent);
}

if (import.meta.main) await main().catch(error => {
  console.error(`${classification} ${error instanceof Error ? error.message : error}`);
  process.exitCode = 1;
});
