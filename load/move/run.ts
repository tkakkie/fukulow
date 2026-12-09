import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, loadavg, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { admissionEvidence } from './diagnostic-admission.ts';
import { diagnosticScope, k6CeilingWarnings, steadyChannelListTimings, steadyRequestRates } from './diagnostic-evidence.ts';
import { captureUbuntuHost } from './diagnostic-host.ts';
import type { DiagnosticSummary } from './diagnostic-integrity.ts';
import { diagnosticLaneLabels, diagnosticRunComplete, reconcileDiagnostic, verifyDiagnosticMoves, verifyMoveOutcomes, type DiagnosticCheck } from './diagnostic-reconcile.ts';
import { buildDiagnosticK6, captureDiagnostic, diagnosticImage, diagnosticK6Sources, diagnosticOutput } from './diagnostic.ts';
import { attributionLabel, diagnosticLabel, diagnosticMode, isCalibratedSendRate, readSampleEnvironment, rejectDiagnosticImage,
  remainingArmsSkipped, sendRateEnvironment, type ReadLanes } from './diagnostic-mode.ts';
import { capturePostgresArm } from './diagnostic-postgres.ts';
import { buildFixture, committedMessagesSql, committedMoveOperations, committedMoves, head, type Seeded } from './fixture.ts';
import { firstArmInvalid, infrastructureFailure, rehearsalChecks, statusFlags, type Attempt, type Measurement, type Result } from './judge.ts';
import { latency, storage } from './measure.ts';
import { movePlacement, runMoveClient } from './placement.ts';
import { moveLimits, stepId, thresholds, type Plan, type Step } from './plan.ts';
import { render, renderDiagnostic } from './report.ts';
import { parseRunArgs, selectRun } from './run-selection.ts';
import { verifyAppSource } from './app-source.ts';
import { command, docker, sampler, sleep, startStack, type Stack } from '../slice5/stack.ts';
import { bootSnapshot } from '../slice5/ubuntu-host.ts';
import { PlacementError, type VerifyPlacement } from '../slice5/ubuntu-placement.ts';
import { assertDockerHeadroom } from '../harness-core/host.ts';
import { stages, type RunCheck } from '../harness-core/stages.ts';
import { breakdownPgImage, breakdownSchedule, verifyBreakdownLaunch, type TimerArm } from './breakdown-plan.ts';
import { captureBreakdownPg } from './breakdown-pg.ts';
import { breakdownDbOptions } from './breakdown-sql.ts';
import { samplerWindows } from './breakdown-control.ts';
import { renderBreakdown } from './breakdown-report.ts';
import { breakdownArm } from './breakdown-summary.ts';

const exec = promisify(execFile);
const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const runLabel = 'io.fukulow.move.run';
const stepLabel = 'io.fukulow.move.step';
const revisionLabel = 'org.opencontainers.image.revision';
const save = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });

export function checkImageRevision(commit: string, revision: string) {
  if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error('--commit requires a full commit SHA');
  if (revision !== commit) throw new Error('App image revision does not equal --commit');
}

// sampled: the run reached its first measured sample. A failure after it is a result and never reruns (#769).
export function canRerun(attempt: Attempt, used: boolean, smoke: boolean, aborted: boolean, sampled: boolean) {
  return attempt.infrastructure === infrastructureFailure && !used && !smoke && !aborted && !sampled;
}

// Report the Docker daemon condition alone. Docker command diagnostics can
// contain fixture parameters and are never copied into public result files.
async function daemonUnavailable() {
  try {
    await exec('docker', ['info', '--format', '{{.ServerVersion}}'], { timeout: 5000 });
    return false;
  } catch (error) {
    const { stderr } = error as { stderr?: string };
    return /cannot connect to the docker daemon|error during connect|docker daemon is not running/i.test(stderr ?? '');
  }
}

function cleanup(project: string, step?: string) {
  const filters = ['--filter', `label=${runLabel}=${project}`, ...(step ? ['--filter', `label=${stepLabel}=${step}`] : [])];
  for (const kind of ['container', 'volume', 'network']) {
    const ids = docker(kind, 'ls', kind === 'container' ? '-aq' : '-q', ...filters).split('\n').filter(Boolean);
    if (ids.length) docker(kind, 'rm', ...(kind === 'container' ? ['-f', '-v'] : []), ...ids);
  }
}

// Confirmed k6 start: a resource sample of the running k6 container (the formal sampler only records a
// sample when the generator container answers; the DIAGNOSTIC capture counts k6 cgroup samples), or a
// MOVE_RESULT with the measured window's start time.
export function k6Started(stdout: string, generatorSamples: number) {
  if (generatorSamples > 0) return true;
  const line = stdout.split('\n').find(l => l.startsWith('MOVE_RESULT '));
  try { return Boolean(line && (JSON.parse(line.slice('MOVE_RESULT '.length)) as { started?: number }).started); } catch { return false; }
}

export async function generator(stack: Stack, seeded: Seeded, p: Plan, step: Step, dir: string, labels: Record<string, string>, k6: string, signal: AbortSignal,
  startSampling: () => void, diagnosticRun = false, readLanes: ReadLanes = 'all', fusedRank = false, dbLog?: string, verify?: VerifyPlacement,
  breakdown?: TimerArm) {
  save(join(dir, 'data.json'), seeded.data);
  save(join(dir, 'tokens.json'), seeded.tokens);
  const name = `${stack.env.LOAD_PROJECT}-k6`;
  const output = diagnosticRun ? diagnosticOutput(dir) : undefined;
  const options = ['--network', stack.network, '--ulimit', 'nofile=65536:65536',
    '--user', `${process.getuid!()}:${process.getgid!()}`, '--cap-drop', 'ALL',
    ...Object.entries(labels).flatMap(([key, value]) => ['--label', `${key}=${value}`]),
    '-v', `${repo}:/work:ro`, '-v', `${dir}:/fixture:ro`, '-w', '/work',
    '-e', 'BASE_URL=http://app:8080', '-e', 'REQUEST_TIMEOUT_SECONDS=10', '-e', `MOVE_STEP=${JSON.stringify(step)}`,
    '-e', `MOVE_SMOKE=${Number(p.smoke)}`, ...(p.rehearsal ? ['-e', 'MOVE_REHEARSAL=1'] : []), ...(readLanes === 'all' ? [] : ['-e', `MOVE_READ_LANES=${readLanes}`]), ...sendRateEnvironment(p),
    ...(output ? ['-e', 'MOVE_DIAGNOSTIC=1', ...output.dockerArgs] : [])];
  const argv = ['run', '--quiet', ...(output?.k6Args ?? []), 'load/move/workload-k6.ts'];
  const prior = head(stack, seeded.data);
  const resources = diagnosticRun ? undefined : sampler(stack, () => name);
  const capture = output ? await captureDiagnostic(stack, name, output.file,
    { partD: seeded.data.organization, reader: seeded.data.otherOrganization }, fusedRank,
    breakdown ? () => samplerWindows(Date.now(), step.arm === 'move') : undefined, breakdown === 'timed') : undefined;
  const breakdownPg = breakdown ? await captureBreakdownPg(stack) : undefined;
  const host = capture && dbLog ? captureUbuntuHost(dirname(dbLog)) : undefined;
  let postgres: Awaited<ReturnType<typeof capturePostgresArm>> | undefined;
  try {
    if (capture && dbLog && !breakdown) postgres = await capturePostgresArm(stack, committedMessagesSql(seeded.data, prior), dbLog);
  } catch { /* An unavailable supplemental capture is reported separately. */ }
  const finishPrevention = async () => capture && dbLog ? {
    postgres: await postgres?.finish().catch(() => undefined), host: host?.finish(), hotChannel: seeded.data.chain.channel,
  } : undefined;
  const seconds = step.part === 'E' ? p.replaySeconds : p.seconds;
  let stdout = '', stderr = '';
  let problem: string | undefined;
  let diagnostic: string | undefined;
  let extra: (Awaited<ReturnType<Awaited<NonNullable<typeof capture>>['finish']>> & {
    k6CeilingWarnings: ReturnType<typeof k6CeilingWarnings>;
  }) | undefined;
  let raw: DiagnosticSummary | undefined;
  let breakdownDb: Awaited<ReturnType<Awaited<ReturnType<typeof captureBreakdownPg>>['finish']>> | undefined;
  let placed = !verify;
  const startedWall = Date.now(), startedMono = performance.now();
  try {
    const timeoutMs = (seconds + 2 * p.drain + 30) * 1000;
    const result = verify
      ? await runMoveClient({ name, dir, options, image: k6, argv: ['k6', ...argv], timeoutMs, verify: (container, role) => {
        verify(container, role);
        placed = true;
      } }, signal)
      : await exec('docker', ['run', '--rm', '--name', name, ...options, k6, ...argv], { signal, timeout: timeoutMs });
    stdout = result.stdout;
    if (diagnosticRun) stderr = result.stderr;
  } catch (error) {
    const exit = error as { code?: number | string; stdout?: string; stderr?: string };
    stdout = exit.stdout ?? '';
    if (diagnosticRun) stderr = exit.stderr ?? '';
    problem = error instanceof PlacementError ? error.message : !placed ? `INVALID placement for ${name}: missing k6 readback`
      : `k6 did not complete successfully (exit ${exit.code ?? 'unknown'})`;
    const first = !diagnosticRun && exit.stderr?.match(/(?:^|\s)msg="([^"]{1,180})"/)?.[1];
    // Keep source/error class clues without any request values or fixture data.
    if (first && first.includes('workload-k6.ts') && /ReferenceError|TypeError|SyntaxError/.test(first))
      diagnostic = first.split(/ReferenceError|TypeError|SyntaxError/)[0].slice(0, 100);
  } finally {
    const endedWall = Date.now(), elapsedMono = performance.now() - startedMono;
    host?.pause();
    postgres?.pause();
    const line = stdout.split('\n').find(l => l.startsWith('MOVE_RESULT '));
    try {
      if (line) raw = JSON.parse(line.slice('MOVE_RESULT '.length)) as DiagnosticSummary;
    } catch {
      problem ??= 'Malformed k6 summary';
    }
    await resources?.stop();
    try {
      if (capture) {
        const steady = raw?.started ? { start: raw.started, end: raw.started + seconds * 1000 } : undefined;
        extra = { ...await capture.finish({ start: startedWall, end: endedWall }, elapsedMono, steady),
          k6CeilingWarnings: k6CeilingWarnings(stderr) };
      }
    } finally {
      if (placed && k6Started(stdout, (resources?.samples.length ?? 0) + (extra?.containers.summary.k6?.samples ?? 0))) startSampling();
    }
    breakdownDb = await breakdownPg?.finish(startedWall, endedWall, committedMessagesSql(seeded.data, prior));
  }
  if (!raw?.lanes) return { problem: problem ?? 'Missing k6 summary', diagnostic, samples: resources?.samples, extra,
    breakdownDb, prevention: await finishPrevention() };
  const evidence = raw.started ? resources?.window(raw.started, raw.started + seconds * 1000) : undefined;
  const measurement: Measurement = { lanes: raw.lanes, topicReaders: raw.topicReaders, evidence: evidence?.evidence };
  if (step.arm === 'move' && step.part !== 'E') {
    try {
      if (diagnosticRun) {
        const committed = committedMoveOperations(stack, seeded.data, prior);
        const verification = breakdown
          ? verifyMoveOutcomes(committed, seeded.data.chain, raw, extra?.k6?.requestOutcomes.filter(row => row.scenario === 'move') ?? [])
          : verifyDiagnosticMoves(committed, seeded.data.chain, raw, extra);
        Object.assign(raw, verification);
        measurement.moveVerified = verification.moveVerified;
      } else {
        const committed = committedMoves(stack, seeded.data, prior);
        measurement.moveVerified = committed > 0 && committed === raw.lanes.move?.accepted;
      }
    } catch (error) {
      if (!diagnosticRun) throw error;
      problem ??= 'DIAGNOSTIC Move verification query failed';
    }
  }
  return { measurement, problem, diagnostic, samples: resources?.samples, cpu: evidence?.cpu, started: raw.started, extra,
    summary: diagnosticRun ? { ...raw, moveVerified: measurement.moveVerified } : undefined, breakdownDb, prevention: await finishPrevention() };
}

const usage = 'Usage: node load/move/run.ts --out NEW_DIRECTORY [--commit FULL_SHA --image IMAGE | --diagnostic [--commit PINNED_SHA] [--arm-ref BRANCH] [--sizes 100,1000] [--round 1] [--read-lanes all|channels|topics] [--send-rate 50..250]] [--smoke | --rehearsal]\n' +
  '       node load/move/run.ts --breakdown-1321 --harness-sha FULL_SHA --out NEW_DIRECTORY (via load/launch.ts)';
// #758 D0 waiter value: Docker VM free space before the image builds, stacks and k6 output.
export const headroomBytes = 20 * 1024 ** 3;

export function diagnosticStatusChecks(captured: boolean, arms: { step: Step; checks: DiagnosticCheck[] }[]): RunCheck[] {
  return [
    { name: 'Diagnostic capture complete', passed: captured, detail: captured ? 'All scheduled arms completed' : 'Incomplete diagnostic capture' },
    ...arms.flatMap(arm => arm.checks.map(check => ({
      name: `${stepId(arm.step)}: ${check.metric}`,
      passed: check.status === 'EVALUATED',
      detail: check.reasons.join('; '),
    }))),
  ];
}

// results.json: complete is false and skipped lists the arms when scheduled work did not all run (for
// example a fail-fast stop). The verdict is still judged with the run's own completeness.
export function scheduledWork(finished: boolean, orderedSteps: Step[], ran: number) {
  const skipped = orderedSteps.slice(ran).map(stepId);
  return { complete: finished && skipped.length === 0, skipped };
}

function postgresImage() {
  const pg = /\n  db:\n    image: (\S+)/.exec(readFileSync(join(repo, 'load/compose.yml'), 'utf8'))?.[1];
  if (!pg) throw new Error('db image not found in load/compose.yml');
  return pg;
}

export async function main(args?: string[]) {
  const { values } = parseRunArgs(args);
  const { mode, selection, p, orderedSteps } = selectRun(values);
  const schedule = selection?.breakdown ? breakdownSchedule(orderedSteps)
    : orderedSteps.map(step => ({ step, id: stepId(step), timers: undefined }));
  if (!values.out || (!selection && (!values.commit || !values.image))) throw new Error(usage);
  const commit = selection ? selection.commit : values.commit!;
  const attribution = selection && attributionLabel(selection.readLanes, p);
  const diagnosticExclusions = `NOT EVALUATED — ${diagnosticScope.notEvaluated.map(row => row.metric).join(' and ')}`;
  const output = resolve(values.out);
  const breakdownLaunch = selection?.breakdown ? verifyBreakdownLaunch(platform(), process.env, values['harness-sha']!,
    command('git', ['-C', repo, 'rev-parse', 'HEAD']), command('git', ['-C', repo, 'status', '--porcelain']), output) : undefined;
  mkdirSync(output, { mode: 0o700 });
  const project = `fukulow-move-${randomUUID()}`;
  const ubuntu = movePlacement(platform(), join(output, 'placement.json'));
  // status.json: setup-failure before the first measured sample, result-failure after it (#769).
  const run = stages(output, mode, project);
  const tag = `fukulow-move-diagnostic:${project}`;
  const stockTag = `fukulow-move-diagnostic:${project}-stock`;
  const k6Tag = `fukulow-move-k6:${project}`;
  const scratch = mkdtempSync(join(platform() === 'darwin' ? '/private/tmp' : tmpdir(), 'fukulow-move-'));
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const results: Result[] = [];
  const diagnosticArms: (Parameters<typeof renderDiagnostic>[0][number] & Record<string, unknown>)[] = [];
  const breakdownArms: ReturnType<typeof breakdownArm>[] = [];
  let rerun = false, complete = false;
  let stoppedEarly: string | undefined;
  const cleanupIssues: string[] = [];
  let image: { id: string; revision: string; patchSha256?: string } | undefined;
  let stockImage: Awaited<ReturnType<typeof diagnosticImage>> | undefined;
  let armSource: ReturnType<typeof verifyAppSource>;
  let armLabel: string | undefined;
  let diagnosticK6Built = false;
  try {
    run.enter('source');
    armSource = verifyAppSource(repo, commit, selection, p.smoke);
    armLabel = armSource && `DIAGNOSTIC / NOT EVIDENCE · ${armSource.ref.replace('refs/remotes/', '')} @ ${armSource.commit}`;
    if (!selection) {
      const inspected = JSON.parse(docker('image', 'inspect', '--format',
        `{"id":{{json .Id}},"revision":{{json (index .Config.Labels "${revisionLabel}")}},"diagnostic":{{json (index .Config.Labels "${diagnosticLabel}")}}}`,
        values.image!)) as { id: string; revision: string; diagnostic: string | null };
      rejectDiagnosticImage(inspected.diagnostic || null);
      checkImageRevision(commit, inspected.revision);
      image = { id: inspected.id, revision: inspected.revision };
    }
    if (!p.smoke && !selection && platform() !== 'darwin') throw new Error('Formal Move measurement requires a Mac');
    if (ubuntu) {
      run.enter('boot-796 check');
      if (bootSnapshot(repo).check.exit !== 0) throw new Error('Linux preflight failed: boot-796.ts check must exit 0');
    }
    let headroom: ReturnType<typeof assertDockerHeadroom> | undefined;
    if (!p.smoke) {
      run.enter('headroom');
      const pg = postgresImage();
      if (selection?.breakdown && pg !== breakdownPgImage) throw new Error('PostgreSQL image differs from the #1321 pin');
      headroom = assertDockerHeadroom(pg, headroomBytes);
    }
    run.enter('build');
    const k6Base = command('make', ['-s', '-C', repo, 'load-image']);
    const k6 = selection ? k6Tag : k6Base;
    if (selection) {
      console.log(`DIAGNOSTIC ${diagnosticScope.sendLane} · ${diagnosticExclusions}`);
      if (armLabel) console.log(armLabel);
      console.log('DIAGNOSTIC: building k6 with the finite arrival schedule');
      await buildDiagnosticK6(repo, k6Base, k6Tag, abort.signal);
      diagnosticK6Built = true;
      if (selection.breakdown) {
        const stockScratch = join(scratch, 'stock');
        mkdirSync(stockScratch);
        console.log('DIAGNOSTIC / NOT EVIDENCE: building the #1321 stock control');
        stockImage = await diagnosticImage(repo, stockScratch, stockTag, abort.signal, { commit });
      }
      console.log('DIAGNOSTIC: building the instrumented Part D image' + (attribution ? ` (${attribution})` : ''));
      image = await diagnosticImage(repo, scratch, tag, abort.signal, selection);
      if (stockImage?.id === image.id) throw new Error('#1321 timed and stock image IDs must differ');
    }
    const [k6Id, k6Arch] = docker('image', 'inspect', '--format', '{{.Id}} {{.Architecture}}', k6).split(' ');
    if (!image) throw new Error('Missing app image');
    const harnessFiles = command('git', ['-C', repo, 'ls-files', '--cached', '--others', '--exclude-standard', '--', 'load/move'])
      .split('\n').filter(file => file.endsWith('.ts') || (selection && (file === selection.patch || diagnosticK6Sources.includes(file))));
    const tracked = ['load/seed.ts', 'load/events.ts', 'load/compose.yml', 'load/channel-log.sql', 'load/slice5/stack.ts',
      'load/slice5/fixture.ts', 'load/slice5/judge.ts', 'load/pool-before-after-summary.ts',
      'load/harness-core/stages.ts', 'load/harness-core/host.ts',
      ...(ubuntu ? ['load/slice5/ubuntu-placement.ts', 'load/slice5/ubuntu-options.ts', 'load/slice5/placement-gate.ts', 'load/slice5/child.ts',
        'load/slice5/ubuntu-host.ts', 'load/harness-core/boot-796.ts', 'load/harness-core/boot-796-files.ts',
        'load/harness-core/cpusets.ts', 'load/harness-core/frequency-container-args.ts', 'load/harness-core/frequency-layout.ts',
        'load/launcher/host-busy.ts'] : []),
      ...(ubuntu || selection ? ['load/harness-core/host-record.ts', 'load/harness-core/thermal.ts'] : []),
      ...(selection ? ['load/pool-stats-schema.ts', 'load/channel-list-admission-schema.ts'] : []), ...harnessFiles];
    save(join(output, selection ? 'DIAGNOSTIC-metadata.json' : 'metadata.json'), {
      // Formal metadata keeps its pre-diagnostic key order; a rehearsal says so first.
      ...(selection ? { mode: diagnosticMode, evidence: false, ...(p.rehearsal && { rehearsal: true }),
        scope: diagnosticScope, laneLabels: diagnosticLaneLabels, sendTimingSampleEvery: 32, readTimingSampleEvery: selection.readTimingSampleEvery, readLanes: selection.readLanes, attribution, commit, armSource, armLabel, image, k6, k6Base, k6Id, project, plan: p }
        : { ...(p.rehearsal && { mode, evidence: false }), commit, image, k6, k6Id, project, plan: p,
          thresholds: { ...thresholds, moveP95Ms: moveLimits } }),
      orderedSteps,
      ...(selection?.breakdown && { label: 'DIAGNOSTIC / NOT EVIDENCE', sendTimingSampleEvery: 1, unadmittedSampleEvery: 32,
        postgresImage: breakdownPgImage, breakdownLaunch, schedule, stockImage }),
      harnessCommit: command('git', ['-C', repo, 'rev-parse', 'HEAD']),
      harnessHashes: Object.fromEntries(tracked.map(file => [file, createHash('sha256').update(readFileSync(join(repo, file))).digest('hex')])),
      machine: { platform: platform(), arch: arch(), os: release(), cpu: cpus().length, memory: totalmem(), load: loadavg(), node: process.version },
      started: new Date().toISOString(),
      ...(headroom && { headroom }),
    });
    for (const { step, id: scheduledId, timers } of schedule) {
      abort.signal.throwIfAborted();
      const row: Result = { ...step, attempts: [] };
      results.push(row);
      let placementInvalid = false;
      for (;;) {
        const id = scheduledId + (row.attempts.length ? '-rerun' : '');
        const labels = { [runLabel]: project, [stepLabel]: id };
        const dir = join(scratch, id);
        mkdirSync(dir, { mode: 0o700 });
        const attempt: Attempt = {};
        row.attempts.push(attempt);
        let stage = 'stack launch';
        let artifacts: object = {};
        let captured: Pick<Awaited<ReturnType<typeof generator>>, 'extra' | 'started' | 'summary' | 'prevention' | 'breakdownDb'> | undefined;
        let reconciliation: ReturnType<typeof reconcileDiagnostic> | undefined;
        let stepCleaned = false;
        const startSampling = () => { stage = 'measurement'; run.startSampling(); };
        run.enter(selection ? `DIAGNOSTIC ${id}` : id);
        try {
          const source = selection?.breakdown ? join(scratch, 'source') : repo;
          const appImage = timers === 'stock' ? stockImage : image;
          if (!appImage) throw new Error('Missing scheduled app image');
          const stack = await startStack({ id, project, source, image: appImage.id, privateDir: dir,
            burst: p.burst, refill: p.refill, labels, port: '0', diagnostic: Boolean(selection && !selection.breakdown),
            ...(selection?.breakdown && { dbOptions: breakdownDbOptions, largerAppLogs: true }),
            appEnvironment: selection && readSampleEnvironment(selection.readTimingSampleEvery), ...(ubuntu && { ubuntu }) });
          stage = 'app image check';
          if (docker('inspect', '--format', '{{.Image}}', stack.app) !== appImage.id) throw new Error('App image changed');
          stage = 'fixture';
          const seeded = await buildFixture(stack, p, step);
          stage = 'measurement setup';
          const measured = step.part === 'A' ? await latency(stack, seeded, p, abort.signal, startSampling)
            : step.part === 'F' ? await storage(stack, seeded, p, step, abort.signal, startSampling)
            : await generator(stack, seeded, p, step, dir, labels, k6, abort.signal, startSampling, Boolean(selection),
              selection?.readLanes, k6Arch === 'arm64', selection && join(output, `DIAGNOSTIC-${id}-postgres.log`), ubuntu?.verify,
              timers);
          attempt.measurement = measured.measurement;
          if ('problem' in measured) attempt.problem = measured.problem;
          artifacts = measured;
          if (selection) {
            if ('extra' in measured) captured = measured;
            if (!selection.breakdown) {
              reconciliation = reconcileDiagnostic(p, step, selection, captured?.summary, captured?.extra, attempt.problem);
              if (reconciliation.problems.length) attempt.problem ??= 'DIAGNOSTIC arm integrity failed';
            }
          }
        } catch (error) {
          // SQL/Compose failures can embed disposable credentials in child-process errors.
          attempt.problem = error instanceof PlacementError ? error.message
            : `${stage} failed (${error instanceof Error ? error.name : 'unknown error'})`;
        } finally {
          placementInvalid = attempt.problem?.startsWith('INVALID placement') ?? false;
          if (!selection && attempt.problem && !placementInvalid && !abort.signal.aborted && await daemonUnavailable())
            attempt.infrastructure = infrastructureFailure;
          try { cleanup(project, id); stepCleaned = true; } catch {
            cleanupIssues.push(`${id}: step cleanup failed`);
            if (selection) attempt.problem ??= 'DIAGNOSTIC arm cleanup failed';
          }
          if (timers) {
            const arm = breakdownArm(p, step, captured?.summary, captured?.extra, captured?.breakdownDb, attempt.problem, timers);
            if (arm.captureProblems.length) attempt.problem ??= 'DIAGNOSTIC breakdown arm capture incomplete';
            breakdownArms.push(arm);
            save(join(output, `DIAGNOSTIC-${id}.json`), {
              label: 'DIAGNOSTIC / NOT EVIDENCE', mode: diagnosticMode, evidence: false, arm, capture: captured?.extra,
              postgres: captured?.breakdownDb, prevention: captured?.prevention,
            });
          } else if (selection) {
            const capture = captured?.extra;
            const { checks, windows, clock, problems, sendTimeout, utilisation, requestOutcomes } =
              reconciliation ?? reconcileDiagnostic(p, step, selection, captured?.summary, capture, attempt.problem);
            const { postgres, host, hotChannel } = captured?.prevention ?? {};
            const steadyCpu = capture?.containers.steadyCpu;
            const steadyRates = steadyCpu && capture?.k6 && steadyRequestRates(steadyCpu.window,
              capture.k6.requestDispatches, capture.k6.requestOutcomes);
            const steadyChannelList = steadyCpu && capture?.app && steadyChannelListTimings(steadyCpu.window, capture.app.timing);
            const steadyWindow = captured?.started ? { start: captured.started, end: captured.started + p.seconds * 1000 } : undefined;
            const admission = selection.splitPools === undefined ? undefined : admissionEvidence(selection.splitPools, capture?.app, steadyWindow);
            const latencies = capture?.k6?.stream.latencies;
            const diagnostics = { sendTimeout, utilisation, requestOutcomes: { counts: requestOutcomes.counts },
              committedMessages: postgres?.committed && { ...postgres.committed, channel: hotChannel },
              steadyCpu, steadyRates, steadyChannelList, admission,
              servedListLatencyMs: { channels: latencies?.channels, reader: latencies?.reader },
              k6CeilingWarnings: capture?.k6CeilingWarnings,
              postgres: postgres && { tableSnapshots: Number(postgres.before !== null) + Number(postgres.after !== null),
                logAutovacuumMinDurationMs: postgres.before?.logAutovacuumMinDurationMs ?? null,
                activitySamples: postgres.samples.filter(Boolean).length, sampleSeconds: postgres.sampleSeconds,
                countsIntervals: postgres.countsDeltas.filter(delta => delta?.rows.some(row => row.status === 'ok')).length,
                log: postgres.log, failures: postgres.failures },
              host: host && { records: Number(host.before !== null) + Number(host.after !== null),
                thermalSamples: host.samples.filter(sample => !('error' in sample)).length, sampleSeconds: host.sampleSeconds } };
            const arm = { mode: diagnosticMode, evidence: false, scope: diagnosticScope, laneLabels: diagnosticLaneLabels,
              readLanes: selection.readLanes, attribution, armSource, armLabel, step, problem: attempt.problem,
              started: captured?.started, windows, clock, checks, problems,
              workload: captured?.summary && { ...captured.summary, mode: diagnosticMode },
              server: capture?.app?.byLane, diagnostics };
            diagnosticArms.push(arm);
            save(join(output, `DIAGNOSTIC-${id}.json`), {
              ...arm, requestExceptions: requestOutcomes.exceptions, capture, prevention: captured?.prevention,
            });
          } else {
            save(join(output, `${id}.json`), { step, ...artifacts, ...attempt });
          }
          rmSync(dir, { recursive: true, force: true });
        }
        // Run-wide: once any arm sampled, every later failure is a result (harness-core README run rules).
        if (!canRerun(attempt, rerun, p.smoke, abort.signal.aborted, run.sampling)) {
          if (!stepCleaned) throw new Error(`${id}: could not clean up this arm`);
          break;
        }
        rerun = true;
        // A failed daemon can leave a whole stack behind. Reclaim the run's
        // resources before starting another arm on the same host.
        for (let i = 0; i < 6 && await daemonUnavailable(); i++) await sleep(5000);
        abort.signal.throwIfAborted();
        cleanup(project);
      }
      run.done(scheduledId);
      if (placementInvalid && !selection) {
        stoppedEarly = `${stepId(step)}: ${row.attempts.at(-1)?.problem}`;
        console.log(`Move harness stopped after ${stoppedEarly}`);
        break;
      }
      if (remainingArmsSkipped(Boolean(selection), row.attempts[0]?.problem) && results.length < schedule.length) {
        stoppedEarly = `${scheduledId}: ${row.attempts[0]?.problem}`;
        console.log(`DIAGNOSTIC stopped after ${scheduledId}: ${row.attempts[0]?.problem}. See DIAGNOSTIC-report.md.`);
        break;
      }
      const invalid = results.length === 1 && results.length < orderedSteps.length ? firstArmInvalid(p, Boolean(selection), row) : [];
      if (invalid.length) {
        stoppedEarly = `${stepId(step)}: ${invalid.join('; ')}`;
        console.log(`Move harness stopped after the first arm ${stepId(step)}: INVALID (${invalid.join('; ')})`);
        break;
      }
    }
    complete = true;
  } finally {
    let cleaned = false;
    try { cleanup(project); cleaned = true; } catch { cleanupIssues.push('run cleanup failed'); }
    if (selection && image) {
      try { docker('image', 'rm', tag); } catch { cleanupIssues.push('DIAGNOSTIC image tag cleanup failed'); }
    }
    if (stockImage) {
      try { docker('image', 'rm', stockTag); } catch { cleanupIssues.push('DIAGNOSTIC stock image tag cleanup failed'); }
    }
    if (diagnosticK6Built) {
      try { docker('image', 'rm', k6Tag); } catch { cleanupIssues.push('DIAGNOSTIC k6 image tag cleanup failed'); }
    }
    rmSync(scratch, { recursive: true, force: true });
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    const finished = complete && cleaned && !abort.signal.aborted;
    const allArms = finished && cleanupIssues.length === 0 && results.length === schedule.length;
    const captured = selection?.breakdown
      ? allArms && breakdownArms.length === schedule.length && breakdownArms.every(arm => arm.captureProblems.length === 0)
      : diagnosticRunComplete(allArms, orderedSteps.length, diagnosticArms);
    const armProblem = results.some(row => row.attempts.at(-1)?.problem !== undefined);
    // Judge before status.json so its flags follow the verdict; a judge() error still reaches run.finish as a summary failure.
    let summary: { report: ReturnType<typeof render>; checks: ReturnType<typeof rehearsalChecks>; clean: boolean } | undefined;
    let summaryError: unknown;
    if (!selection) {
      try {
        const report = render(p, results, finished);
        const checks = p.rehearsal ? rehearsalChecks(p, results) : [];
        summary = { report, checks, clean: allArms && checks.every(check => !check.problems.length) };
      } catch (error) { summaryError = error; }
    }
    const passed = selection ? captured : summary !== undefined && finished
      && (p.rehearsal ? summary.clean : p.smoke ? summary.report.verdict.functional === 'PASS' : summary.report.verdict.overall === 'PASS');
    const checks = mode !== 'rehearsal' ? undefined : selection ? diagnosticStatusChecks(captured, diagnosticArms) : [
      { name: 'Rehearsal complete and clean', passed: summary?.clean === true,
        detail: summary?.clean ? 'All scheduled arms completed and passed' : 'Incomplete rehearsal or failed checks' },
      ...(summary?.checks.map(check => ({ name: check.step, passed: check.problems.length === 0, detail: check.problems.join('; ') })) ?? []),
    ];
    let line = '';
    const status = run.finish(() => {
      if (selection?.breakdown) {
        const skipped = schedule.slice(breakdownArms.length).map(arm => arm.id);
        const report = renderBreakdown(commit, breakdownArms, skipped, captured, cleanupIssues);
        save(join(output, 'DIAGNOSTIC-results.json'), report.json);
        writeFileSync(join(output, 'DIAGNOSTIC-report.md'), report.markdown, { mode: 0o600 });
        line = `DIAGNOSTIC / NOT EVIDENCE: #1321 capture ${captured ? 'complete' : 'incomplete'}`;
      } else if (selection) {
        const skipped = orderedSteps.slice(diagnosticArms.length).map(stepId);
        save(join(output, 'DIAGNOSTIC-results.json'), { mode: diagnosticMode, evidence: false, scope: diagnosticScope,
          ...(p.rehearsal && { rehearsal: true }), readLanes: selection.readLanes, attribution, complete: captured,
          cleanupIssues, armSource, armLabel, arms: diagnosticArms, skipped });
        const reportAttribution = isCalibratedSendRate(p) ? attribution : undefined;
        writeFileSync(join(output, 'DIAGNOSTIC-report.md'),
          renderDiagnostic(diagnosticArms, skipped, captured, selection.readLanes, reportAttribution, armLabel), { mode: 0o600 });
        line = `DIAGNOSTIC ${p.rehearsal ? 'REHEARSAL ' : ''}capture ${captured ? 'complete' : 'incomplete'}` + (attribution ? ` · ${attribution}` : '')
          + (p.rehearsal ? ' (never evidence)' : '') + ` · ${diagnosticExclusions}`;
      } else {
        if (!summary) throw summaryError;
        const { report, checks, clean } = summary;
        save(join(output, 'results.json'), { ...(p.rehearsal && { mode, evidence: false, rehearsalClean: clean, checks }),
          ...scheduledWork(finished, orderedSteps, results.length), ...(stoppedEarly === undefined ? {} : { stoppedEarly }),
          cleanupIssues, results, ...report.verdict });
        writeFileSync(join(output, 'report.md'), report.markdown, { mode: 0o600 });
        line = p.rehearsal ? `Move harness REHEARSAL ${clean ? 'clean' : 'not clean'} (never evidence)`
          : `Move harness ${p.smoke ? 'functional ' + report.verdict.functional : report.verdict.overall}`;
      }
    }, { ...statusFlags({ passed, finished, cleanupIssues: cleanupIssues.length, stoppedEarly: stoppedEarly !== undefined, armProblem,
      diagnostic: Boolean(selection), diagnosticIncomplete: Boolean(selection) && !captured, judged: summary && { p, results, verdict: summary.report.verdict } }),
    interrupted: abort.signal.aborted, summaryInvalidates: true, checks });
    if (line) console.log(line);
    console.log(`Move harness status ${status.outcome} (${mode}, evidence ${status.evidence})`);
    if (!passed || status.summaryFailed) process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    const safe = error instanceof Error && !('stderr' in error) ? error.message : 'A required command failed';
    console.error(safe);
    process.exitCode = 1;
  });
}
