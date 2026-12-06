// #515 slice 5 runner (approved pre-registration, 2026-11-17).
//   --build [--night N] : daytime only; builds both release images (night N's commits, default nights 1-2) and,
//     when the night includes Part D, the Part D test binaries into --work. An image already labelled with its commit is kept.
//   --night 1|2|3 : the overnight measurement (night 1 = Part A, night 2 = Parts B, C, D, night 3 = Part C rerun).
//   --smoke : tiny settings through the same code; never evidence.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, hostname, platform, release, tmpdir, totalmem } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { outsideCheckout } from '../proxy-target.ts';
import { dbSettings, fixture, isNight, isUbuntu, longBody, nights, partA, partB, partC, partD, rounds, scope as originalScope, thresholds, timelineEnv, requireMergedHarness, type Arm, type ArmCommits } from './config.ts';
import { appliedSettingsSQL, autovacuumSQL, channelLogSQL, checksumSQL, prefillSQL, relationBytesSQL, relationSizesSQL, settleSQL, watchedRelationsSQL } from './fixture.ts';
import { judgePartA, judgePartB, judgePartC, evidenceComplete, stepIncomplete, closedLoopNonSuccess, confirmedPartDInfrastructure, vacuumCost, type Counts, type RunA, type RunB, type RunC, type RunD, type StepA } from './judge.ts';
import { createChildRunner, onOutputMarker } from './child.ts';
import { createPartDArtifactWriter, postgresImage, runPartD } from './part-d.ts';
import { readResults, scorePartDFiles } from './report.ts';
import { command, dbCommand, docker, seed, send, sampler, sleep, snapshot, startStack, timed, walDump, walWindow, type Seeded, type Stack } from './stack.ts';

import { stages } from '../harness-core/stages.ts';
import { launcherArtifacts, launcherClaim, ubuntuCpuSets, ubuntuMode } from './ubuntu-options.ts';
import { bootProblems, bootSnapshot, checkBootConditions, checkLauncherPreflight, checkRehearsalGates, hostPlacement, localHost, preflightHost, readDockerInfo, ubuntuHostProblems } from './ubuntu-host.ts';
import { composePlacement, runPlacedClient, verifyContainer, type Placement, type VerifyPlacement } from './ubuntu-placement.ts';
import { buildUbuntuPartD, checkUbuntuPartDBinary, saveUbuntuPartDBinary } from './ubuntu-part-d.ts';
import { judgeIdentity, ubuntuArmPinsDiffer, ubuntuStopFaults } from './ubuntu-judgment.ts';
import { projectedSessionMinutes, type RehearsalStackTimes } from './rehearsal-time.ts';

export const artifacts = {
  runs: 'runs',
  metadata: 'metadata.json',
  results: 'results.json',
  summary: 'summary.json',
  buildLog: (arm: Arm) => `build-${arm}.log`,
  cargoBuildLog: (arm: Arm) => `cargo-${arm}.log`,
  runA: (cell: string, round: number, arm: Arm) => `A-${cell}-${round}-${arm}`,
  runB: (cell: string, round: number, arm: Arm) => `B-${cell}-${round}-${arm}`,
  runC: (cell: string, round: number, arm: Arm) => `C-${cell}-${round}-${arm}`,
  stack: 'stack.json',
  appLog: 'app.log',
  result: 'result.json',
  relationSizes: 'relation-sizes.json',
  rateLog: (rate: number) => `k6-${rate}.log`,
  walDump: (rate: number) => `waldump-${rate}.txt`,
  statements: (rate: number) => `pg_stat_statements-${rate}.txt`,
  k6Log: 'k6.log',
  replayLog: (cell: string) => `k6-${cell}.log`,
  replayWsLog: (cell: string) => `k6-r2-${cell}.log`,
  replayResult: (cell: string) => `result-${cell}.json`,
} as const;

const rehearsalTimingSource = 'load/slice5/rehearsal-time.ts';
export const harness = ['config.ts', 'judge.ts', 'fixture.ts', 'stack.ts', 'send-k6.ts', 'replay-k6.ts', 'replay-ws-k6.ts', 'run.ts', 'report.ts',
  'child.ts', 'part-d.ts', 'ubuntu-options.ts', 'ubuntu-host.ts', 'ubuntu-placement.ts', 'placement-gate.ts', 'ubuntu-part-d.ts', 'ubuntu-judgment.ts',
  'ubuntu-launch-record.ts', 'server-cpu.ts'].map(f => `load/slice5/${f}`).concat([
  'load/harness-core/stages.ts', 'load/harness-core/cpusets.ts', 'load/harness-core/frequency-layout.ts', 'load/harness-core/frequency-container-args.ts',
  'load/harness-core/host-record.ts', 'load/harness-core/host.ts', 'load/harness-core/thermal.ts', 'load/launcher/host-busy.ts',
  'load/harness-core/boot-796.ts', 'load/harness-core/boot-796-files.ts', 'load/harness-core/postgres.ts',
  ...['frequency.sh', 'affinity.sh', 'grub.cfg', 'fukulow796.slice', 'fukulow796-host.service', '49-fukulow668-scopes.rules',
    'housekeeping-scope.conf', 'housekeeping-slice.conf', 'housekeeping-service.conf'].map(f => `load/harness-core/boot-796/${f}`),
  'load/channel-log.ts', 'load/channel-log.sql', 'load/compat.ts', 'load/compose.yml', 'load/delivery.ts', 'load/events.ts',
  'load/log-compare/database.ts', 'load/log-compare/diagnostics.ts', 'load/proxy-judgment.ts', 'load/proxy-target.ts',
  'load/scheduler.ts', 'load/seed.ts', 'load/session-layout.ts', 'load/sessions.ts', 'web/src/api-schema.d.ts', rehearsalTimingSource,
]);

// The Mac nights keep their per-part retry budget. Ubuntu faults stop the session.
export function createAttempt(check: () => void, interruption: () => string, faults: string[], logError = console.error, sampling?: () => boolean) {
  const rerunUsed = new Set<string>();
  return async function attempt<T>(part: string, id: string, f: (rerun: boolean) => Promise<T>, infrastructure?: (result: T) => string | undefined): Promise<T | undefined> {
    let rerun = false;
    for (;;) {
      let result: T | undefined, reason: string;
      try {
        check();
        result = await f(rerun);
        const fault = infrastructure?.(result);
        if (!fault) return result;
        reason = fault;
      } catch (error) {
        if (infrastructure && !interruption() && !sampling) throw error;
        // UUIDs (passwords, tokens) and hex secrets never reach artifacts.
        reason = (error instanceof Error ? error.message.split('\n')[0].slice(0, 200) : 'unknown')
          .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '<id>').replace(/[0-9a-f]{32,}/gi, '<hex>');
      }
      faults.push(`${id}: ${sampling ? (sampling() ? 'result-failure: ' : 'setup-failure: ') : ''}${reason}`); logError(`slice5: ${id} failed (${reason})`);
      if (sampling) throw new Error(`${id}: ${sampling() ? 'result-failure' : 'setup-failure'}`);
      if (interruption() || rerunUsed.has(part)) return result;
      rerunUsed.add(part); faults.push(`${id}: rerun (the part's single infrastructure rerun)`);
      rerun = true;
    }
  };
}

type Run = RunA | RunB | RunC | RunD;
type Plan = { rounds: readonly (readonly Arm[])[]; cellsA: readonly typeof partA.cells[number][]; cellsB: readonly string[]; cellsC?: readonly string[] };
type Output = {
  output: string;
  parts: readonly string[];
  plan: Plan;
  results: Run[];
  save: (path: string, data: unknown) => void;
  writePartDArtifact: ReturnType<typeof createPartDArtifactWriter>;
};

export async function runParts({ output, parts, plan, results, save, writePartDArtifact }: Output, {
  attempt, partARun, partBRun, partCRun, partDRun, strict,
}: {
  attempt: ReturnType<typeof createAttempt>;
  strict?: boolean;
  partARun: (arm: Arm, round: number, cell: typeof partA.cells[number]) => Promise<RunA>;
  partBRun: (arm: Arm, round: number, cell: string) => Promise<RunB>;
  partCRun: (arm: Arm, round: number) => Promise<RunC[]>;
  partDRun: (arm: Arm, round: number, rerun: boolean) => Promise<RunD>;
}) {
  for (const part of parts) {
    for (const [i, pair] of plan.rounds.entries()) for (const arm of pair) {
      const round = i + 1;
      if (part === 'A') for (const cell of plan.cellsA) { const r = await attempt('A', artifacts.runA(cell.name, round, arm), () => partARun(arm, round, cell)); if (r) results.push(r); }
      if (part === 'B') for (const cell of plan.cellsB) { const r = await attempt('B', artifacts.runB(cell, round, arm), () => partBRun(arm, round, cell)); if (r) results.push(r); }
      if (part === 'C') { const r = await attempt('C', `C-${round}-${arm}`, () => partCRun(arm, round)); if (r) results.push(...r); }
      const saveResults = () => save(`${output}/${artifacts.results}`, results);
      if (part === 'D') {
        const r = await attempt('D', `D-${round}-${arm}`, async rerun => {
          const result = await partDRun(arm, round, rerun);
          // A strict attempt can stop after Part D has written its round file.
          if (strict) {
            results.push(result);
            writePartDArtifact(artifacts.results, saveResults);
          }
          return result;
        },
          result => result.failure && (strict ? result.failure.cause !== 'assertion' : confirmedPartDInfrastructure(result))
            ? `${strict ? result.failure.cause : 'infrastructure'} (${result.failure.evidence.join(', ')})` : undefined);
        if (!strict) {
          if (r) results.push(r);
          writePartDArtifact(artifacts.results, saveResults);
        }
      } else saveResults();
    }
  }
}

export function finishNight({ output, parts, plan, results, save, writePartDArtifact }: Output, {
  scope, night, smoke, failed, interrupted, faults, cleanupErrors, armCommits, pins, invalidReasons, rehearsalTime,
}: {
  scope: string;
  night: string | undefined;
  smoke: boolean;
  failed: boolean;
  interrupted: string;
  faults: string[];
  cleanupErrors: string[];
  armCommits: Record<Arm, string>;
  pins?: ArmCommits;
  invalidReasons?: string[];
  rehearsalTime?: { wallMinutes: number; projectedFullSessionMinutes: number | null; hardTimeoutMinutes: number; withinTimeout: boolean };
}) {
  const runs = <T>(p: string) => results.filter(r => r.part === p) as T[];
  const scoredD = parts.includes('D') ? scorePartDFiles(output, readResults(output), plan.rounds, pins) : undefined;
  const verdicts = [
    ...plan.cellsA.map(c => judgePartA(runs<RunA>('A').map(r => judgeIdentity(r, pins)), c.name)), ...plan.cellsA.map(c => vacuumCost(runs<RunA>('A').map(r => judgeIdentity(r, pins)), c.name)),
    ...plan.cellsB.map(c => judgePartB(runs<RunB>('B').map(r => judgeIdentity(r, pins)), c)), ...(plan.cellsC ?? partC.cells).map(c => judgePartC(runs<RunC>('C').map(r => judgeIdentity(r, pins, armCommits)), c, armCommits)),
    ...(scoredD?.verdicts ?? []),
  ].filter(v => parts.includes((v as { part?: string }).part ?? 'A'));
  const problems = [...(invalidReasons ?? [])];
  if (pins) {
    if (failed || interrupted) problems.push(interrupted || 'runner failed');
    if (cleanupErrors.length) problems.push('cleanup errors');
    if (ubuntuArmPinsDiffer(armCommits, results, pins)) problems.push('Ubuntu arm pins differ');
    problems.push(...ubuntuStopFaults(faults));
    if (scoredD?.failed) problems.push('Part D stopped or its round files are invalid');
  }
  const summaryVerdicts = problems.length
    ? verdicts.map(v => ({ ...v, status: 'INVALID', reasons: [...(v.reasons ?? []), ...problems], metrics: [] }))
    : verdicts;
  failed ||= problems.length > 0 || (!pins && (scoredD?.failed ?? false));
  const saveSummary = () => save(`${output}/${artifacts.summary}`, { scope, night, smoke, failed, interrupted, faults, cleanupErrors, verdicts: summaryVerdicts, ...(pins && { invalidReasons, rehearsalTime }), finished: new Date().toISOString() });
  if (parts.includes('D')) writePartDArtifact(artifacts.summary, saveSummary);
  else saveSummary();
  return failed || interrupted || cleanupErrors.length ? 1 : 0;
}

if (import.meta.main) {
  const usage = 'node load/slice5/run.ts --work /abs/work (--build [--night 1|2|3] | --night 1|2|3 --out /abs/new/dir) [--smoke] [--parts A,B,C,D] [--storage-candidate <full SHA> with --night 1]';
  const args = process.argv.slice(2);
  const flag = (name: string) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
  if (args.includes('--help') && isUbuntu(flag('--night'))) {
    console.log(`${nights.u1.scope}\nnode load/slice5/run.ts --work /abs/work --night u1|u2 (--build | --out /abs/new/dir (--smoke | --rehearsal | --recorded) --cpu-sets SETS)\nRecorded runs also need --chain-dir /abs/launcher/chain`);
    process.exit(0);
  }
  if (args.includes('--help')) { console.log(`${originalScope}\n${usage}`); process.exit(0); }
  const wallStarted = performance.now();
  if (process.version !== 'v26.13.1') throw new Error('Use Node 26.13.1');
  const work = outsideCheckout(flag('--work') ?? (() => { throw new Error(usage); })());
  const build = args.includes('--build');
  const nightFlag = flag('--night');
  if (nightFlag !== undefined && !isNight(nightFlag)) throw new Error(usage);
  const night = nightFlag;
  const ubuntu = isUbuntu(night) ? nights[night] : undefined;
  if (!ubuntu && (args.includes('--rehearsal') || args.includes('--recorded') || args.includes('--cpu-sets')))
    throw new Error('Ubuntu stages and --cpu-sets require --night u1 or u2');
  if (ubuntu && build && args.some(a => ['--smoke', '--rehearsal', '--recorded'].includes(a)))
    throw new Error('--build must run separately from Ubuntu stages');
  const mode = ubuntu && !build ? ubuntuMode(args) : undefined;
  const smoke = args.includes('--smoke'), rehearsal = mode === 'rehearsal', neverEvidence = smoke || rehearsal;
  const chainDir = flag('--chain-dir');
  const claim = mode === 'recorded' || (mode && chainDir && process.env.FUKULOW_LAUNCH_JOB) ? launcherClaim(process.env) : undefined;
  const cpuSets = mode ? ubuntuCpuSets(flag('--cpu-sets')) : undefined;
  if (ubuntu && platform() !== 'linux') throw new Error('Ubuntu entries require Linux');
  if (claim && (!chainDir || !isAbsolute(chainDir))) throw new Error('Recorded runs require --chain-dir with the launcher chainDir');
  const launch = claim && launcherArtifacts(claim, chainDir!);
  if (!build && night === undefined) throw new Error(usage);
  const storageCandidate = flag('--storage-candidate');
  if (args.includes('--storage-candidate') && (night !== '1' || !/^[0-9a-f]{40}$/.test(storageCandidate ?? ''))) {
    throw new Error('--storage-candidate requires --night 1 and a full commit SHA');
  }
  const scope = storageCandidate ? '#620 storage remeasurement using #515 slice 5 Part A conditions' : ubuntu?.scope ?? originalScope;
  const originalCommits = nights[night ?? '1'].commits;
  const armCommits = storageCandidate ? { B: originalCommits.B, A: storageCandidate } : originalCommits;
  const full = Object.fromEntries((['B', 'A'] as Arm[]).map(arm => [arm, command('git', ['rev-parse', `${armCommits[arm]}^{commit}`])])) as Record<Arm, string>;
  const tag = (arm: Arm) => `fukulow-slice5:${arm.toLowerCase()}-${full[arm].slice(0, 12)}`;
  // Per-commit trees: a reused --work never builds or tests one commit from another commit's extracted source.
  const source = (arm: Arm) => `${work}/src-${arm}-${full[arm].slice(0, 12)}`;
  const save = (path: string, data: unknown) => writeFileSync(path, JSON.stringify(data, null, 2));
  const { run, stop, check, interruption, startDeadline } = createChildRunner({ spawn, docker, setTimeout, clearTimeout });
  process.on('SIGINT', () => stop('interrupted')); process.on('SIGTERM', () => stop('interrupted'));

  function extract(arm: Arm) {
    if (existsSync(source(arm))) return;
    mkdirSync(source(arm), { recursive: true });
    command('git', ['archive', '--format=tar', `--output=${source(arm)}.tar`, full[arm]]);
    command('tar', ['-xf', `${source(arm)}.tar`, '-C', source(arm)]);
  }
  if (build) {
    mkdirSync(work, { recursive: true });
    for (const arm of ['B', 'A'] as Arm[]) {
      extract(arm);
      const existing = spawnSync('docker', ['image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', tag(arm)], { encoding: 'utf8' });
      const keep = existing.status === 0 && existing.stdout.trim() === full[arm];
      console.log(`slice5: ${keep ? 'keeping' : 'building'} ${arm} ${full[arm]}`);
      if (!keep) {
        const image = await run('docker', ['build', '--label', `org.opencontainers.image.revision=${full[arm]}`, '-t', tag(arm), source(arm)], { timeoutMs: 3600_000 });
        writeFileSync(`${work}/${artifacts.buildLog(arm)}`, image.stdout + image.stderr);
        if (image.code !== 0) throw new Error(`image build failed for ${arm}`);
      }
      if (ubuntu) docker('pull', postgresImage(source(arm)));
      if (night !== undefined && !(nights[night].parts as readonly string[]).includes('D')) continue;
      // rust-embed needs web/dist to exist; Part D runs one DB test, so an empty one suffices (as in CI lint).
      mkdirSync(`${source(arm)}/web/dist`, { recursive: true });
      const test = ubuntu ? await buildUbuntuPartD(source(arm), run) : await run('cargo', ['test', '--locked', '--release', '-p', 'fukulow-server', '--lib', '--no-run'], { cwd: source(arm), timeoutMs: 3600_000 });
      writeFileSync(`${work}/${artifacts.cargoBuildLog(arm)}`, test.stdout + test.stderr);
      if (test.code !== 0) throw new Error(`Part D test build failed for ${arm}`);
      if (ubuntu) saveUbuntuPartDBinary(source(arm), test.stdout);
    }
    if (ubuntu) docker('pull', command('make', ['-s', 'load-image']));
    console.log(`slice5: built ${tag('B')} and ${tag('A')}`);
    process.exit(0);
  }

  const output = outsideCheckout(flag('--out') ?? (() => { throw new Error(usage); })());
  if (existsSync(output)) throw new Error('Output directory already exists');
  mkdirSync(`${output}/${artifacts.runs}`, { recursive: true });
  const config = nights[night!];
  const parts = (flag('--parts')?.split(',') ?? config.parts) as string[];
  if (!smoke && (flag('--parts') || parts.join() !== config.parts.join())) throw new Error('A formal night runs exactly its pre-registered parts');
  function smokeRates() {
    const v = flag('--smoke-rates');
    if (v && !smoke) throw new Error('--smoke-rates is smoke-only');
    return v ? v.split(',').map(Number) : [50];
  }
  const status = mode ? stages(output, mode, launch?.session, { includeStage: true }) : undefined;
  const scratch = mkdtempSync(`${tmpdir()}/slice5-`);
  const project = `slice5-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const deadline = startDeadline(config.hardTimeoutMinutes);
  const tiny = { rates: smokeRates(), seconds: 10, perChannel: 25, replay: [20_000, 10_000], requests: 20, warmups: 2, warmupB: 5, secondsB: 10, vusB: 16, topics: '500' };
  const plan = {
    rates: smoke ? tiny.rates : rehearsal ? [partA.rates[0]] : [...partA.rates], seconds: neverEvidence ? tiny.seconds : partA.seconds,
    perChannel: smoke ? tiny.perChannel : fixture.perChannel, rounds: neverEvidence ? [rounds[0]] : rounds,
    cellsA: neverEvidence ? [partA.cells[0]] : partA.cells, cellsB: neverEvidence ? [partB.cells[1]] : partB.cells,
    ...(mode && { cellsC: neverEvidence ? [partC.cells[0]] : partC.cells }),
    replaySizes: smoke ? tiny.replay : fixture.replayChannels.map(c => c.messages), requests: neverEvidence ? tiny.requests : partC.requests,
    warmups: smoke ? tiny.warmups : partC.warmups, warmupB: smoke ? tiny.warmupB : partB.warmupSeconds,
    secondsB: neverEvidence ? tiny.secondsB : partB.seconds, vusB: smoke ? tiny.vusB : partB.vus, senderSeconds: rehearsal ? 30 : 60 };
  const settingsHash = createHash('sha256').update(JSON.stringify({ plan, dbCommand: dbCommand(), partA, partB, partC, partD, fixture, dbSettings })).digest('hex');
  const images: Partial<Record<Arm, string>> = {};
  const results: Run[] = [];
  const faults: string[] = [], cleanupErrors: string[] = [], invalidReasons: string[] = [];
  const placement: Placement[] = [];
  const metadata: Record<string, unknown> = mode ? { scope, night, stage: mode, neverEvidence, parts, commits: full, images, plan, cpuSets, placement,
    launch, hostRecord: { before: `${output}/host-before.json`, after: `${output}/host-after.json` },
    thermal: launch && existsSync(launch.thermalPath) ? { path: launch.thermalPath, status: 'REPORT ONLY' } : undefined } : {};
  const saveMetadata = () => save(`${output}/${artifacts.metadata}`, metadata);
  const verify: VerifyPlacement = (name, role) => verifyContainer(name, role, entry => {
    placement.push(entry);
    if (entry.problem) invalidReasons.push(`${name}: ${entry.problem}`);
    saveMetadata();
  });
  const startSampling = () => { if (status && !status.sampling) status.startSampling(); };
  let bootBefore: ReturnType<typeof bootSnapshot> | undefined;
  const sha = (path: string) => createHash('sha256').update(readFileSync(path)).digest('hex');
  let k6: string;
  const hash16 = (n: number) => createHash('sha256').update(`160/${n}`).digest().readUInt16BE(0);
  const bodies = { short: fixture.shortBody, long: longBody(hash16) };

  const stackOverheadMs: RehearsalStackTimes = {};
  const primaryLoadMs = new WeakMap<Stack, number>();
  async function withStack<T>(part: 'A' | 'B' | 'C', arm: Arm, id: string, limiter: { burst: number; refill: number }, body: (stack: Stack, seeded: Seeded, dir: string, privateDir: string) => Promise<T>) {
    const started = rehearsal ? performance.now() : 0;
    const dir = `${output}/${artifacts.runs}/${id}`, privateDir = `${scratch}/${id}`;
    mkdirSync(dir, { recursive: true }); mkdirSync(privateDir, { mode: 0o700 });
    const stack = await startStack({ arm, id, project, source: source(arm), image: images[arm]!, privateDir, ...limiter, ...(ubuntu && { ubuntu: { placement: composePlacement, verify } }) });
    let complete = false;
    try {
      const seeded = await seed(stack);
      stack.sql('CREATE EXTENSION IF NOT EXISTS pg_stat_statements;');
      save(`${dir}/${artifacts.stack}`, { arm, commit: full[arm], appImage: docker('inspect', '--format', '{{.Image}}', stack.app), dbImage: docker('inspect', '--format', '{{.Image}}', stack.db),
        composeSha256: sha(`${source(arm)}/load/compose.yml`), deploySha256: Object.fromEntries(['init-db-roles.sh', 'db-roles.sql', 'db-role-settings.sql', 'db-grants.sql'].map(f => [f, sha(`${source(arm)}/deploy/${f}`)])),
        dbSettings: stack.sql("SELECT json_object_agg(name, setting) FROM pg_settings WHERE name IN ('max_wal_size','checkpoint_timeout','autovacuum','shared_buffers','max_connections','synchronous_commit')"),
        started: new Date().toISOString() });
      const result = await body(stack, seeded, dir, privateDir);
      complete = true;
      return result;
    } finally {
      try { const logs = stack.dc('logs', '--no-color', '--timestamps', 'app'); writeFileSync(`${dir}/${artifacts.appLog}`, logs); } catch { cleanupErrors.push(`${id}: logs`); }
      try { stack.down(); } catch { cleanupErrors.push(`${id}: compose cleanup failed`); }
      rmSync(privateDir, { recursive: true, force: true });
      if (rehearsal && complete) (stackOverheadMs[part] ??= []).push(performance.now() - started - (primaryLoadMs.get(stack) ?? 0));
    }
  }
  // Deterministic settled fixture; the checksum is taken before any API send.
  function prefill(stack: Stack, arm: Arm, seeded: Seeded, counts: number[]) {
    const t0 = performance.now();
    // Reloptions first, so insert-triggered autovacuum never starts on the prefill itself.
    stack.sql(autovacuumSQL);
    stack.sql(prefillSQL(seeded.organization, seeded.channels, counts));
    stack.sql(channelLogSQL(arm, seeded.organization, seeded.channels.filter((_, i) => counts[i] > 0)));
    // Applied (not intended) settings join the run identity: a setting missing in one arm makes the cell INVALID.
    const applied = stack.sql(appliedSettingsSQL);
    return { checksum: stack.sql(checksumSQL), prefillMs: performance.now() - t0, settings: createHash('sha256').update(settingsHash + applied).digest('hex'), applied };
  }
  function settle(stack: Stack) { const cost = timed(stack, settleSQL); return { ...cost, watched: JSON.parse(stack.sql(watchedRelationsSQL)) as number[] }; }
  const generatorName = () => `${project}-k6-${randomUUID().slice(0, 8)}`;
  async function generator(stack: Stack, privateDir: string, script: string, env: Record<string, string>, timeoutMs: number, name: string) {
    const options = ['--network', stack.network, '-v', `${resolve('.')}:/work:ro`, '-v', `${privateDir}:/fixture:ro`, '-w', '/work',
      '-e', 'BASE_URL=http://app:8080', ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`])];
    const timePrimaryLoad = rehearsal && script !== 'load/slice5/replay-ws-k6.ts';
    const started = timePrimaryLoad ? performance.now() : 0;
    const r = ubuntu ? await runPlacedClient({ name, dir: privateDir, options: [...options, '-e', 'SLICE5_STAGE_MARKERS=1', '--user', `${process.getuid!()}:${process.getgid!()}`],
      image: k6, argv: ['k6', 'run', '--quiet', script], run, verify, timeoutMs,
      onOutput: onOutputMarker('SLICE5_SAMPLING', startSampling) })
      : await run('docker', ['run', '--rm', '--name', name, ...options, k6, 'run', '--quiet', script], { env: stack.env, name, timeoutMs });
    if (timePrimaryLoad) primaryLoadMs.set(stack, (primaryLoadMs.get(stack) ?? 0) + performance.now() - started);
    const line = r.stdout.split('\n').find(l => l.startsWith('SLICE5_RESULT '));
    const start = Number(/SLICE5_START (\d+)/.exec(r.stdout + r.stderr)?.[1]);
    return { code: r.code ?? 1, log: r.stderr, result: line ? JSON.parse(line.slice(14)) : undefined, start };
  }
  const counts = (row: Record<string, number | null> | undefined): Counts => ({ attempted: row?.attempted ?? -1, accepted: row?.accepted ?? -1,
    rejected429: row?.rejected429 ?? -1, rejected503: row?.rejected503 ?? -1, otherErrors: row?.otherErrors ?? -1, clientTimeouts: row?.clientTimeouts ?? -1,
    transportErrors: row?.transportErrors ?? -1, droppedIterations: row?.droppedIterations ?? -1, p95: row?.p95 ?? null });

  async function partARun(arm: Arm, round: number, cell: typeof partA.cells[number]): Promise<RunA> {
    const id = artifacts.runA(cell.name, round, arm);
    return withStack('A', arm, id, { burst: partA.sendBurst, refill: partA.sendRefillPerSecond }, async (stack, seeded, dir, privateDir) => {
      const { checksum, prefillMs, settings, applied } = prefill(stack, arm, seeded, seeded.channels.map(() => plan.perChannel));
      const body = bodies[cell.body];
      const retry = [];
      for (let i = 0; i < partA.retryTargets; i++) {
        const target = { member: i, channel: seeded.channels[0], client_message_id: randomUUID(), body };
        // SendMessageRequest rejects unknown fields, so send only the request body.
        await send(stack, seeded, i, target.channel, { client_message_id: target.client_message_id, body: target.body }); retry.push(target);
      }
      save(`${privateDir}/data.json`, { organization: seeded.organization, otherOrganization: seeded.otherOrganization, reader: seeded.reader,
        channels: cell.channels === 1 ? [seeded.channels[0]] : seeded.channels, body, retry });
      save(`${privateDir}/tokens.json`, seeded.tokens);
      const settled = settle(stack);
      const storage0 = Number(stack.sql(relationBytesSQL));
      const sizes0 = JSON.parse(stack.sql(relationSizesSQL)) as unknown;
      let gen: string | undefined;
      const samples = sampler(stack, () => gen);
      const steps: StepA[] = [], maintenance: unknown[] = [];
      try {
        for (const [k, rate] of plan.rates.entries()) {
          check();
          // Before every step: VACUUM (ANALYZE), CHECKPOINT, 5 s idle. Its cost belongs to the previous step (Q3).
          const vacuum = timed(stack, 'VACUUM (ANALYZE);'), checkpoint = timed(stack, 'CHECKPOINT;');
          if (k) { steps[k - 1].vacuumAfter = vacuum; steps[k - 1].checkpointAfter = checkpoint; } else maintenance.push({ beforeFirstStep: { vacuum, checkpoint } });
          await sleep(partA.idleSeconds * 1000);
          stack.sql('SELECT pg_stat_statements_reset();');
          const before = snapshot(stack, settled.watched);
          gen = generatorName();
          const r = await generator(stack, privateDir, 'load/slice5/send-k6.ts', { SLICE5_MODE: 'open', SLICE5_RATE: String(rate), SLICE5_SECONDS: String(plan.seconds),
            SLICE5_CHANNELS: String(cell.channels), SLICE5_RETRY_RATE: String(partA.retryRate), SLICE5_DRAIN: String(partA.drainSeconds) }, (plan.seconds + 120) * 1000, gen);
          gen = undefined;
          const after = snapshot(stack, settled.watched);
          writeFileSync(`${dir}/${artifacts.rateLog(rate)}`, r.log);
          if (r.code !== 0 || !r.result || !Number.isFinite(r.start)) throw new Error(`generator failed at ${rate}/s`);
          const wal = walWindow(stack, before, after);
          const dump = walDump(stack, before.lsn, after.lsn, `${dir}/${artifacts.walDump(rate)}`);
          writeFileSync(`${dir}/${artifacts.statements(rate)}`, stack.sql('SELECT calls, round(mean_exec_time::numeric,3), round(total_exec_time::numeric,1), left(query,200) FROM pg_stat_statements ORDER BY total_exec_time DESC LIMIT 25'));
          const window = samples.window(r.start, r.start + (plan.seconds + partA.drainSeconds) * 1000);
          steps.push({ rate, seconds: plan.seconds, send: counts(r.result.send?.all), retry: counts(r.result.retry?.all), reader: counts(r.result.reader?.all), evidence: window.evidence, wal,
            vacuumAfter: { walBytes: NaN, ms: NaN }, checkpointAfter: { walBytes: NaN, ms: NaN, buffersWritten: NaN },
            ...{ cpu: window.cpu, walDump: dump, lsn: { start: before.lsn, end: after.lsn } } } as StepA);
        }
        const vacuum = timed(stack, 'VACUUM (ANALYZE);'), checkpoint = timed(stack, 'CHECKPOINT;');
        steps.at(-1)!.vacuumAfter = vacuum; steps.at(-1)!.checkpointAfter = checkpoint;
      } finally { await samples.stop(); }
      const result: RunA = { part: 'A', cell: cell.name, round, arm, commit: full[arm], image: images[arm]!, settingsHash: settings, fixtureChecksum: checksum,
        complete: steps.length === plan.rates.length, smoke: neverEvidence, steps,
        storage: { bytes: Number(stack.sql(relationBytesSQL)) - storage0, accepted: steps.reduce((s, x) => s + x.send.accepted, 0) } };
      save(`${dir}/${artifacts.result}`, { ...result, prefillMs, appliedSettings: applied, settle: settled, maintenance });
      // #620 diagnosis: taken after the judged storage reading, so it never changes it.
      save(`${dir}/${artifacts.relationSizes}`, { before: sizes0, after: JSON.parse(stack.sql(relationSizesSQL)) as unknown });
      return result;
    });
  }

  async function partBRun(arm: Arm, round: number, cellName: string): Promise<RunB> {
    const cell = partA.cells.find(c => c.name === cellName)!, id = artifacts.runB(cellName, round, arm);
    return withStack('B', arm, id, { burst: partB.sendBurst, refill: partB.sendRefillPerSecond }, async (stack, seeded, dir, privateDir) => {
      const { checksum, settings } = prefill(stack, arm, seeded, seeded.channels.map(() => plan.perChannel));
      save(`${privateDir}/data.json`, { organization: seeded.organization, otherOrganization: seeded.otherOrganization, reader: seeded.reader,
        channels: cell.channels === 1 ? [seeded.channels[0]] : seeded.channels, body: bodies[cell.body], retry: [] });
      save(`${privateDir}/tokens.json`, seeded.tokens);
      settle(stack); await sleep(partA.idleSeconds * 1000);
      let gen: string | undefined;
      const samples = sampler(stack, () => gen, true, cpuSets?.server);
      gen = generatorName();
      const r = await generator(stack, privateDir, 'load/slice5/send-k6.ts', { SLICE5_MODE: 'closed', SLICE5_VUS: String(plan.vusB), SLICE5_WARMUP: String(plan.warmupB),
        SLICE5_SECONDS: String(plan.secondsB), SLICE5_CHANNELS: String(cell.channels), SLICE5_DRAIN: '11' }, (plan.warmupB + plan.secondsB + 120) * 1000, gen).finally(() => samples.stop());
      gen = undefined;
      writeFileSync(`${dir}/${artifacts.k6Log}`, r.log);
      if (r.code !== 0 || !r.result || !Number.isFinite(r.start)) throw new Error('generator failed');
      const window = samples.window(r.start + plan.warmupB * 1000, r.start + (plan.warmupB + plan.secondsB) * 1000);
      const lane = r.result.send as Record<string, Record<string, number>>;
      // A missing window is missing evidence, never zero errors.
      const nonSuccess = closedLoopNonSuccess(r.result);
      const result: RunB = { part: 'B', cell: cellName, round, arm, commit: full[arm], image: images[arm]!, settingsHash: settings, fixtureChecksum: checksum, complete: true, smoke: neverEvidence,
        acceptedPerSecond: lane.measured.accepted / plan.secondsB, measured: counts(lane.measured), nonSuccess,
        hostCpuMeanPercent: cpuSets ? window.cpu.serverMean! : window.cpu.vmMean, evidence: window.evidence };
      save(`${dir}/${artifacts.result}`, { ...result, cpu: window.cpu, windows: lane, reader: r.result.reader });
      return result;
    });
  }

  async function partCRun(arm: Arm, round: number): Promise<RunC[]> {
    const out: RunC[] = [];
    for (const cellName of partC.cells) {
      if (plan.cellsC && !plan.cellsC.some(name => name === cellName)) continue;
      const id = artifacts.runC(cellName, round, arm);
      const cell = await withStack('C', arm, id, { burst: partA.sendBurst, refill: partA.sendRefillPerSecond }, async (stack, seeded, dir, privateDir) => {
        const sizes = seeded.channels.map((_, i) => plan.replaySizes[i] ?? 0);
        const { checksum, settings } = prefill(stack, arm, seeded, sizes);
        settle(stack);
        save(`${privateDir}/tokens.json`, seeded.tokens);
        let generation: string | null = null;
        if (arm === 'A') {
          const r = await fetch(`${stack.base}/api/v1/orgs/${seeded.organization}/channels/${seeded.channels[0]}/events?after_seq=0&limit=1`, { headers: { Authorization: `Bearer ${seeded.tokens[0]}` } });
          if (r.status !== 200) throw new Error('history_generation lookup failed');
          generation = (await r.json() as { history_generation: string }).history_generation;
        }
        check();
        const [size, depth] = cellName.split('-'), index = size === '1M' ? 0 : 1;
        save(`${privateDir}/data.json`, { organization: seeded.organization, otherOrganization: seeded.otherOrganization, reader: seeded.reader,
          channel: seeded.channels[index], size: plan.replaySizes[index], generation });
        timed(stack, 'VACUUM (ANALYZE);'); timed(stack, 'CHECKPOINT;'); await sleep(partA.idleSeconds * 1000);
        let gen: string | undefined;
        const samples = sampler(stack, () => gen);
        gen = generatorName();
        const r = await generator(stack, privateDir, 'load/slice5/replay-k6.ts', { SLICE5_ARM: arm, SLICE5_DEPTH: depth, SLICE5_READERS: String(partC.readers),
          SLICE5_WARMUPS: String(plan.warmups), SLICE5_REQUESTS: String(plan.requests), SLICE5_LIMIT: String(partC.limit), SLICE5_RECENT_WINDOW: String(partC.recentWindow),
          SLICE5_SENDER_RATE: String(partC.senderRate), SLICE5_SENDER_SECONDS: String(plan.senderSeconds) }, (plan.senderSeconds + 120) * 1000, gen).finally(() => samples.stop());
        gen = undefined;
        writeFileSync(`${dir}/${artifacts.replayLog(cellName)}`, r.log);
        if (r.code !== 0 || !r.result || !Number.isFinite(r.start)) throw new Error(`generator failed for ${cellName}`);
        const window = samples.window(r.start, r.start + plan.senderSeconds * 1000);
        const res = r.result;
        const run: RunC = { part: 'C', cell: cellName, round, arm, commit: full[arm], image: images[arm]!, settingsHash: settings, fixtureChecksum: checksum, complete: true, smoke: neverEvidence,
          p95: res.p95, requests: res.pages, invalidPages: res.invalidPages, outsideSender: res.outsideSender, readerErrors: res.readerErrors,
          sender: counts(res.sender), senderRate: partC.senderRate, senderSeconds: plan.senderSeconds, evidence: window.evidence };
        // R2 (Q4, report-only): WebSocket replay of a 50-position gap, after and never alongside the judged R1.
        const ws = await generator(stack, privateDir, 'load/slice5/replay-ws-k6.ts', { SLICE5_ARM: arm, SLICE5_LIMIT: String(partC.limit),
          SLICE5_READERS: String(partC.readers), SLICE5_WS_ITERATIONS: String(smoke ? 3 : partC.wsIterations) }, 240_000, generatorName());
        writeFileSync(`${dir}/${artifacts.replayWsLog(cellName)}`, ws.log);
        run.r2 = ws.code === 0 && ws.result ? { status: 'REPORT ONLY', ...ws.result } : { status: 'NOT EVALUATED' };
        save(`${dir}/${artifacts.replayResult(cellName)}`, { ...run, p50: res.p50, max: res.max, other: res.other, cpu: window.cpu, outsideSender: res.outsideSender,
          r2: ws.code === 0 && ws.result ? { status: 'REPORT ONLY', ...ws.result } : { status: 'NOT EVALUATED', reason: 'R2 generator failed' } });
        return run;
      });
      out.push(cell);
    }
    return out;
  }

  const attempt = createAttempt(check, interruption, faults, console.error, status && (() => status.sampling));
  const writePartDArtifact = createPartDArtifactWriter(cleanupErrors);
  const partDContext = { output, project, full, smoke: neverEvidence, ...(ubuntu && { ubuntu: { verify, staging: scratch, startSampling } }), timelineEnvironment: () => timelineEnv(process.env, smoke ? tiny.topics : undefined),
    source, save, run, check, interruption, cleanupErrors, writePartDArtifact };
  const nightOutput = { output, parts, plan, results, save, writePartDArtifact };
  let failed = false;
  try {
    status?.enter('preflight');
    if (ubuntu) {
      saveMetadata();
      bootBefore = bootSnapshot();
      metadata.bootBefore = bootBefore;
      saveMetadata();
      const info = readDockerInfo();
      metadata.docker = info;
      const host = localHost(output);
      save(`${output}/host-before.json`, host);
      const problems = [...bootProblems(bootBefore), ...ubuntuHostProblems(host)];
      invalidReasons.push(...problems);
      if (problems.length) throw new Error(problems.join(', '));
      const masks = hostPlacement();
      metadata.hostPlacementBefore = masks;
      if (masks.problem) {
        invalidReasons.push(masks.problem);
        throw new Error(masks.problem);
      }
      metadata.bootConditionsBefore = checkBootConditions();
      preflightHost(info, output);
      if (rehearsal) metadata.rehearsalGates = checkRehearsalGates();
      if (mode === 'recorded' && launch) checkLauncherPreflight(launch);
    }
    k6 = command('make', ['-s', 'load-image']);
    requireMergedHarness(smoke, smoke || command('git', ['merge-base', 'HEAD', 'origin/main']) === command('git', ['rev-parse', 'HEAD']));
    for (const arm of ['B', 'A'] as Arm[]) {
      extract(arm);
      const label = docker('image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}', tag(arm));
      if (label !== full[arm]) throw new Error(`image ${tag(arm)} is not ${full[arm]}; run --build first`);
      images[arm] = docker('image', 'inspect', '--format', '{{.Id}}', tag(arm));
      if (ubuntu) {
        docker('image', 'inspect', '--format', '{{.Id}}', postgresImage(source(arm)));
        if (parts.includes('D')) checkUbuntuPartDBinary(source(arm));
      }
    }
    if (!ubuntu) docker('pull', k6);
    Object.assign(metadata, { scope, night, smoke: neverEvidence, parts, storageCandidate, commits: full, images, k6, k6Id: docker('image', 'inspect', '--format', '{{.Id}}', k6), plan, settingsHash,
      thresholds, dbCommand: dbCommand(), node: process.version, machine: { platform: platform(), arch: arch(), release: release(), hostname: hostname(), cpus: cpus().length, memory: totalmem() },
      docker: ubuntu ? metadata.docker : JSON.parse(docker('info', '--format', '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}}}')),
      harnessCommit: command('git', ['rev-parse', 'HEAD']), dirty: command('git', ['status', '--porcelain', '--untracked-files=no']) + command('git', ['status', '--porcelain', '--', 'load']),
      harnessHashes: Object.fromEntries(harness.filter(p => (ubuntu || p !== rehearsalTimingSource) && existsSync(p)).map(p => [p, sha(p)])), started: new Date().toISOString() });
    saveMetadata();
    if (ubuntu && mode !== 'smoke' && metadata.dirty) throw new Error('Ubuntu rehearsal and recorded runs require a clean harness');
    status?.done('preflight');
    status?.enter('workload');
    const runTimeline = (arm: Arm, round: number, rerun: boolean) => runPartD(arm, round, rerun, partDContext);
    await runParts(nightOutput, { attempt, strict: Boolean(ubuntu), partARun, partBRun, partCRun,
      partDRun: rehearsal ? async (arm, round, rerun) => {
        const started = performance.now();
        const result = await runTimeline(arm, round, rerun);
        if (result.complete && !result.failure) (stackOverheadMs.D ??= []).push(performance.now() - started);
        return result;
      } : runTimeline });
    if (rehearsal && (!status?.sampling || results.some(r => r.part === 'A' ? r.steps.some(step => stepIncomplete(step).length)
      : r.part === 'B' || r.part === 'C' ? !evidenceComplete(r.evidence) : !r.complete)))
      throw new Error('Rehearsal sample evidence incomplete');
    status?.done('workload');
  } catch (error) {
    failed = true;
    if (ubuntu && !faults.length) faults.push(`${status?.stage}: ${invalidReasons.join(', ') || (status?.stage === 'preflight' && error instanceof Error && !('cmd' in error) ? error.message : 'runner failed (details suppressed)')}`);
    // Child errors may carry seed SQL or credentials: never serialize them.
    console.error(`slice5: runner failed (${interruption() || 'details suppressed'})`);
  } finally {
    if (ubuntu) {
      try {
        const after = bootSnapshot();
        metadata.bootAfter = after;
        invalidReasons.push(...bootProblems(bootBefore ?? after, after));
        if (!bootBefore) invalidReasons.push('pre-run boot readback unavailable');
        const host = localHost(output);
        save(`${output}/host-after.json`, host);
        invalidReasons.push(...ubuntuHostProblems(host));
        const masks = hostPlacement();
        metadata.hostPlacementAfter = masks;
        if (masks.problem) invalidReasons.push(masks.problem);
        metadata.bootConditionsAfter = checkBootConditions();
      } catch { invalidReasons.push('post-run host readback unavailable or boot conditions differ'); }
      try { saveMetadata(); } catch { invalidReasons.push('failed to save post-run metadata'); }
    }
    clearTimeout(deadline);
    try { rmSync(scratch, { recursive: true, force: true }); }
    catch (error) {
      if (!ubuntu) throw error;
      cleanupErrors.push('scratch cleanup failed');
    }
    const wallMinutes = (performance.now() - wallStarted) / 60_000;
    const rehearsalTime = rehearsal && ubuntu ? { wallMinutes, hardTimeoutMinutes: config.hardTimeoutMinutes,
      projectedFullSessionMinutes: projectedSessionMinutes(ubuntu.parts, stackOverheadMs),
      withinTimeout: wallMinutes < config.hardTimeoutMinutes && interruption() !== 'hard timeout' } : undefined;
    if (ubuntu && wallMinutes >= config.hardTimeoutMinutes) invalidReasons.push('session exceeded the hard timeout');
    let exitCode = 1;
    const summarize = () => {
      exitCode = finishNight(nightOutput, { scope, night, smoke: neverEvidence, failed, interrupted: interruption(), faults, cleanupErrors, armCommits: ubuntu ? full : armCommits,
        pins: ubuntu?.commits, invalidReasons, rehearsalTime });
    };
    if (status) {
      if (rehearsalTime) console.log(`slice5: rehearsal observed ${wallMinutes.toFixed(2)} min, full session projected ${rehearsalTime.projectedFullSessionMinutes?.toFixed(2) ?? 'n/a'} min (report only), hard timeout ${config.hardTimeoutMinutes} min`);
      status.enter('aggregation');
      const finalStatus = status.finish(summarize, { get failed() { return exitCode !== 0; }, interrupted: Boolean(interruption()),
        get invalidEvidence() { return exitCode !== 0; }, summaryInvalidates: true });
      if (finalStatus.summaryFailed) exitCode = 1;
    } else summarize();
    console.log(`slice5: artifacts ${output}`);
    // Exit explicitly: a leaked timer must never hold the overnight waiter.
    process.exit(exitCode);
  }
}
