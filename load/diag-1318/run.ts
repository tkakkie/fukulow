import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { snapshotFile, stageSnapshot } from '../search-engines/d3r/snapshot.ts';
import { command, docker } from '../slice5/stack.ts';
import { writeBodies } from './bodies.ts';
import { createOutput, sessionDisk } from './disk.ts';
import { expectedDatabaseBytes, fixtureInput } from './fixture.ts';
import { startingState } from './fixture-state.ts';
import { startHost } from './host.ts';
import { compare, decide, type Result } from './judge.ts';
import { ownership, refuseLeftovers } from './ownership.ts';
import { arms, channelCount, drainSeconds, limits, preflightPlan, rates, runPreflight, sampleSeconds, schedule, seconds, seed,
  settings, stageSHash, targetTerms, termsTolerance, type Window } from './plan.ts';
import { loadStageS } from './search.ts';
import { pending, preflightInput, selectRate, sessionInput } from './session.ts';
import { checkZonePlacement } from './geometry.ts';
import { capture, physicalInput, publish, readGeometry, restoreData, verifyRestored } from './physical-fixture.ts';
import { prepareData } from './prepare.ts';
import { qualify } from './qualify.ts';
import { createStack, dbImage, k6Image, template } from './stack.ts';
import { cellRecordingBytes, residualPlan, residualRehearsalSeconds, totalRecordingBytes } from './residual-plan.ts';
import { runWalCheck } from './wal-check.ts';
import { walLabel, walPlan } from './wal-check-report.ts';
import { measure } from './window.ts';

const modes = ['check', 'prepare', 'preflight', 'rehearsal', 'run', 'wal-check'] as const;
const appPin = /^sha256:[a-f0-9]{64}$/;

export function options(args: string[]) {
  const {values} = parseArgs({args, options: {
    check: {type: 'boolean'}, prepare: {type: 'boolean'}, preflight: {type: 'boolean'}, rehearsal: {type: 'boolean'}, run: {type: 'boolean'},
    'wal-check': {type: 'boolean'}, residual: {type: 'boolean'},
    out: {type: 'string'}, fixture: {type: 'string'}, 'fixture-sha256': {type: 'string'}, 'app-image': {type: 'string'},
    'stage-s': {type: 'string'}, 'wal-budget-gb': {type: 'string'}, 'preflight-receipt': {type: 'string'},
    rate: {type: 'string'}, resume: {type: 'string'}, 'resume-sha256': {type: 'string'},
  }});
  const selected = modes.filter(mode => values[mode]);
  assert.equal(selected.length, 1, 'specify exactly one of --check, --prepare, --preflight, --rehearsal, --run, --wal-check');
  return {mode: selected[0], ...values};
}

export function checkPlan() {
  return {stage: 'Stage W', label: 'DIAGNOSTIC', evidence: false, seed, rates, seconds, repeats: 2, schedule: schedule(),
    conditional: {when: 'D1a clears C1/C2 at both rates and fails at least one of C3–C6', schedule: schedule(true)},
    sampleSeconds, drainSeconds, channelCount, targetTerms, termsTolerance, arms, limits, dbImage, k6Image, settings,
    stageS: {sha256: stageSHash, tails: [0, 3000, 18000, 116000]},
    gates: ['Send-capable W1 artifact', 'Ubuntu #796', 'launcher HOST-BUSY', 'separate run approval'],
    sourceDatabaseBytes: expectedDatabaseBytes,
    preflight: preflightPlan, walSelection: 'same per-rate winner required'};
}

async function main(args: string[]) {
  const opt = options(args);
  const {mode, residual} = opt;
  assert.ok(!residual || mode === 'check' || mode === 'wal-check' || mode === 'rehearsal',
    '--residual requires --check, --wal-check or --rehearsal');
  const walDiagnostic = mode === 'wal-check' || mode === 'rehearsal' && residual;
  assert.ok(!walDiagnostic || !opt['stage-s'], 'WAL diagnostics do not take --stage-s');
  const stageS = opt['stage-s'] ? loadStageS(opt['stage-s']) : undefined;
  if (mode === 'check') {
    console.log(JSON.stringify(residual ? residualPlan : {...checkPlan(), stageSVerified: !!stageS}, null, 2));
    return;
  }
  assert.ok(mode !== 'run' || (stageS && opt['preflight-receipt']), '--run requires --stage-s and --preflight-receipt');
  assert.ok(mode === 'run' || !opt['preflight-receipt'], '--preflight-receipt is only for --run');
  const rate = opt.rate === undefined ? undefined : Number(opt.rate);
  assert.ok(rate === undefined || (mode === 'run' && (rate === 50 || rate === 250)), '--rate is only for --run at 50 or 250');
  assert.ok(!opt.resume && !opt['resume-sha256'] || (mode === 'run' && opt.resume && opt['resume-sha256']),
    '--resume and --resume-sha256 are paired --run options');
  assert.ok(opt.out && opt.fixture && opt['fixture-sha256'] && opt['app-image'], 'missing --out, --fixture, --fixture-sha256 or --app-image');
  assert.match(opt['app-image'], appPin, 'use an immutable app image ID');
  let walBudget = 0;
  if (mode === 'run' || mode === 'preflight' || walDiagnostic) {
    walBudget = 1_000_000_000 * Number(opt['wal-budget-gb']);
    assert.ok(Number.isSafeInteger(walBudget) && walBudget > 0, 'timed modes need a positive --wal-budget-gb');
  }

  const out = resolve(opt.out);
  const save = (name: string, data: unknown) => writeFileSync(join(out, name), JSON.stringify(data, null, 2) + '\n');
  const label = walDiagnostic ? walLabel : mode === 'run' ? 'DIAGNOSTIC' : 'NOT EVIDENCE';
  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => controller.abort(new Error(`interrupted by ${signal}`));
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
  let resources: ReturnType<typeof ownership> | undefined;
  let hasOutput = false;
  try {
    const host = startHost(out);
    refuseLeftovers();
    const app = opt['app-image'];
    const revision = command('git', ['rev-parse', 'HEAD']);
    const path = resolve(opt.fixture), sha = opt['fixture-sha256'];
    const {verify, checkClaim} = host;
    const prepare = mode === 'prepare' || mode === 'rehearsal' && !residual;
    const input = prepare
      ? {kind: 'logical' as const, fixture: await fixtureInput(path, sha, mode === 'rehearsal')}
      : {kind: 'physical' as const, fixture: physicalInput(path, sha, app, revision)};
    const disk = input.kind === 'physical' ? sessionDisk(input.fixture.manifest, walBudget) : {
      docker: input.fixture.small ? 0 : Math.ceil(3.5 * input.fixture.bytes + 66_000_000_000),
      output: input.fixture.small ? 0 : Math.ceil(1.5 * input.fixture.bytes),
    };
    if (residual) disk.output += mode === 'rehearsal' ? cellRecordingBytes : totalRecordingBytes;
    createOutput(out, host.dockerRoot, disk);
    hasOutput = true;
    save('plan.json', residual ? (mode === 'rehearsal' ? {...residualPlan, rehearsal: true,
      maxWalSizeGB: [16], duration: residualRehearsalSeconds, planned: residualPlan.rate * residualRehearsalSeconds,
      totalRecordingBytes: cellRecordingBytes} : residualPlan) : walDiagnostic ? walPlan : {...checkPlan(), label});
    host.record();
    host.check([]);
    if (input.kind === 'logical') {
      const {fixture} = input;
      assert.equal(docker('image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}',
        app), fixture.commit, 'app image revision does not match the W1 export');
      save('inputs.json', {app, fixture, revision, disk});
      resources = ownership(checkClaim);
      const source = await createStack(resources, undefined, app, verify, disk.docker, controller.signal, true);
      await source.migrate();
      await restoreData(source.db, fixture.dump, resources, controller.signal);
      resources.assertOwned('container', source.db);
      prepareData(query => source.sql(template, query), fixture, facts => save('term-reload.json', facts));
      const {fingerprint: state} = startingState(query => source.sql(template, query), fixture.organization);
      const geometry = readGeometry(source, template, fixture.small, row => save('prepared-geometry.json', row));
      checkZonePlacement(query => source.sql(template, query), geometry, row => save('term-zones.json', row));
      const probe = join(out, 'comparability');
      mkdirSync(probe, {mode: 0o700});
      // Prevent new template clients while the app probe uses a disposable clone.
      source.admin(`ALTER DATABASE ${template} ALLOW_CONNECTIONS false;`);
      const search = await qualify(source, probe, controller.signal, fixture, geometry, state, facts => save('search-comparability.json', facts));
      const manifest = await capture(out, source, resources, fixture, app, revision, geometry, search, state, controller.signal);
      await resources.close();
      resources = ownership(checkClaim);
      const restored = await createStack(resources, out, app, verify, 0, controller.signal, false);
      resources.assertOwned('container', restored.db);
      verifyRestored(restored, manifest, row => save('restored-geometry.json', row));
      await resources.close();
      resources = undefined;
      publish(out, manifest);
      save('status.json', {label, status: 'prepared'});
      return;
    }

    const {fixture} = input;
    const {manifest} = fixture;
    const binding = {revision, image: app, fixture: fixture.sha256, stageS: stageSHash};
    const preflightBinding = {...binding, walBudget};
    const windows: Result[] = opt.resume ? sessionInput(opt.resume, opt['resume-sha256']!, binding) : [];
    if (mode === 'run') {
      preflightInput(opt['preflight-receipt']!, preflightBinding);
      selectRate(pending(windows).left, rate);
    }
    assert.ok('remaining' in disk);
    save('inputs.json', {app, fixture, walBudget, disk});
    let stack;
    try {
      const directory = await stageSnapshot(fixture.archive, manifest.snapshot, out);
      controller.signal.throwIfAborted();
      resources = ownership(checkClaim);
      stack = await createStack(resources, directory, app, verify, disk.remaining, controller.signal, false);
    } finally { rmSync(join(out, snapshotFile), {force: true}); }
    resources.assertOwned('container', stack.db);
    verifyRestored(stack, manifest, row => save('restored-geometry.json', row));
    const common = {stack, manifest,
      signal: controller.signal, walBudget, verify, resources, requireIdle: (ids: string[]) => host.check(ids)};
    let summary: unknown;
    let report: unknown;
    let walReport: Awaited<ReturnType<typeof runWalCheck>> | undefined;
    let checkpoint: {binding: typeof binding; windows: Result[]} | undefined;
    docker('image', 'inspect', k6Image);
    const bodies = await writeBodies(out);
    save('bodies-meta.json', bodies);
    const execute = async (window: Window, duration: number) => {
      host.check([stack.db]);
      const dir = join(out, `W-${window.rate}-${window.arm}-${window.repeat}`);
      mkdirSync(dir, {mode: 0o700});
      return measure({...common, dir, bodies: bodies.file, window, duration});
    };
    if (mode === 'preflight') {
      await runPreflight(execute);
    } else if (walDiagnostic) {
      walReport = await runWalCheck({...common, out, bodies: bodies.file, checkHost: host.check,
        residual: residual ? {checkClaim, rehearsal: mode === 'rehearsal'} : undefined});
      summary = {label, status: 'completed', ...(residual ? {evidence: false, rehearsal: mode === 'rehearsal'} : {})};
    } else {
      assert.ok(stageS);
      for (const window of selectRate(pending(windows).left, rate)) windows.push(await execute(window, seconds[window.rate]));
      let state = pending(windows);
      if (rate === undefined && state.left.length) {
        for (const window of state.left) windows.push(await execute(window, seconds[window.rate]));
        state = pending(windows);
      }
      host.check([stack.db], false);
      checkpoint = {binding, windows};
      if (state.left.length) summary = {label, status: 'partial', next: state.left[0]};
      else {
        const comparison = compare(windows, state.extra);
        report = {label, evidence: false, d1bTriggered: state.extra, comparison, decision: decide(comparison, stageS)};
        summary = {label, status: 'completed'};
      }
    }
    await resources.close();
    resources = undefined;
    if (mode === 'preflight') {
      controller.signal.throwIfAborted();
      const receipt = JSON.stringify({binding: preflightBinding, preflight: preflightPlan}, null, 2) + '\n';
      writeFileSync(join(out, 'preflight.json'), receipt, {flag: 'wx'});
      summary = {label, status: 'timed preflight completed', receiptSha256: createHash('sha256').update(receipt).digest('hex')};
    }
    if (report) save('report.json', report);
    if (walReport) {
      controller.signal.throwIfAborted();
      save(residual ? 'residual-report.json' : 'wal-check-report.json', walReport);
    }
    if (checkpoint) save('windows.json', checkpoint);
    save('status.json', summary);
  } catch (error) {
    if (hasOutput) save('status.json', {label, status: 'INVALID', ...(residual ? {evidence: false, rehearsal: mode === 'rehearsal'} : {}), error: error instanceof Error ? error.message : String(error)});
    throw error;
  } finally {
    try { await resources?.close(); }
    finally {
      process.off('SIGTERM', interrupt);
      process.off('SIGINT', interrupt);
    }
  }
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(process.argv.slice(2).some(arg => arg === '--wal-check' || arg === '--residual') ? `${walLabel} / INVALID\n${message}` : message);
    process.exitCode = 1;
  }
}
