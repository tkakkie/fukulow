import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { command, docker } from '../slice5/stack.ts';
import { writeBodies } from './bodies.ts';
import { expectedDatabaseBytes, fixtureInput } from './fixture.ts';
import { diskHeadroom, localDocker, startHost } from './host.ts';
import { compare, decide, type Result } from './judge.ts';
import { ownership, refuseLeftovers } from './ownership.ts';
import { arms, channelCount, drainSeconds, limits, rates, sampleSeconds, schedule, seconds, seed,
  settings, stageSHash, targetTerms, termsTolerance, type Window } from './plan.ts';
import { loadStageS } from './search.ts';
import { pending, selectRate, sessionInput } from './session.ts';
import { createStack, dbImage, k6Image } from './stack.ts';
import { measure, onClone } from './window.ts';

const modes = ['check', 'preflight', 'rehearsal', 'run'] as const;
const appPin = /^sha256:[a-f0-9]{64}$/;

export function options(args: string[]) {
  const {values} = parseArgs({args, options: {
    check: {type: 'boolean'}, preflight: {type: 'boolean'}, rehearsal: {type: 'boolean'}, run: {type: 'boolean'},
    out: {type: 'string'}, fixture: {type: 'string'}, 'fixture-sha256': {type: 'string'}, 'app-image': {type: 'string'},
    'stage-s': {type: 'string'}, 'wal-budget-gb': {type: 'string'},
    'preflight-rate': {type: 'string'}, 'preflight-seconds': {type: 'string'},
    rate: {type: 'string'}, resume: {type: 'string'}, 'resume-sha256': {type: 'string'},
  }});
  const selected = modes.filter(mode => values[mode]);
  assert.equal(selected.length, 1, 'specify exactly one of --check, --preflight, --rehearsal, --run');
  return {mode: selected[0], ...values};
}

export function checkPlan() {
  return {stage: 'Stage W', label: 'DIAGNOSTIC', evidence: false, seed, rates, seconds, repeats: 2, schedule: schedule(),
    conditional: {when: 'D1a clears C1/C2 at both rates and fails at least one of C3–C6', schedule: schedule(true)},
    sampleSeconds, drainSeconds, channelCount, targetTerms, termsTolerance, arms, limits, dbImage, settings,
    stageS: {sha256: stageSHash, tails: [0, 3000, 18000, 116000]},
    gates: ['Send-capable W1 artifact', 'Ubuntu #796', 'launcher HOST-BUSY', 'separate run approval'],
    sourceDatabaseBytes: expectedDatabaseBytes,
    ambiguity: ['risk class at interpolated tails', 'selection if rates disagree', 'full-size preflight rate and duration']};
}

async function main(args: string[]) {
  const opt = options(args);
  const stageS = opt['stage-s'] ? loadStageS(opt['stage-s']) : undefined;
  if (opt.mode === 'check') {
    console.log(JSON.stringify({...checkPlan(), stageSVerified: !!stageS}, null, 2));
    return;
  }
  const rehearsal = opt.mode === 'rehearsal';
  const formal = opt.mode === 'run';
  const preflightRate = Number(opt['preflight-rate']);
  const preflightSeconds = Number(opt['preflight-seconds']);
  const load = formal || opt['preflight-rate'] !== undefined || opt['preflight-seconds'] !== undefined;
  assert.ok(!formal || stageS, '--run requires the pinned --stage-s report');
  const rate = opt.rate === undefined ? undefined : Number(opt.rate);
  assert.ok(rate === undefined || (formal && (rate === 50 || rate === 250)), '--rate is only for --run at 50 or 250');
  assert.ok(!opt.resume && !opt['resume-sha256'] || (formal && opt.resume && opt['resume-sha256']),
    '--resume and --resume-sha256 are paired --run options');
  assert.ok(opt.out && opt.fixture && opt['fixture-sha256'] && opt['app-image'], 'missing --out, --fixture, --fixture-sha256 or --app-image');
  assert.match(opt['app-image'], appPin, 'use an immutable app image ID');
  assert.ok(!load || formal || (!rehearsal && (preflightRate === 50 || preflightRate === 250) &&
    Number.isSafeInteger(preflightSeconds) && preflightSeconds >= sampleSeconds && preflightSeconds < seconds[preflightRate] &&
    preflightSeconds % sampleSeconds === 0), 'full-size timed preflight needs the approved rate and duration (10 s grid)');
  assert.ok(!formal || (!opt['preflight-rate'] && !opt['preflight-seconds']), 'preflight settings are for --preflight');
  const walBudget = load ? 1_000_000_000 * Number(opt['wal-budget-gb']) : 0;
  assert.ok(Number.isSafeInteger(walBudget) && (!load || walBudget > 0), 'timed modes need a positive --wal-budget-gb');

  localDocker();
  refuseLeftovers();
  const out = resolve(opt.out);
  mkdirSync(out, {mode: 0o700});
  const save = (name: string, data: unknown) => writeFileSync(join(out, name), JSON.stringify(data, null, 2) + '\n');
  const label = formal ? 'DIAGNOSTIC' : 'NOT EVIDENCE';
  save('plan.json', {...checkPlan(), label});
  const controller = new AbortController();
  const interrupt = (signal: NodeJS.Signals) => controller.abort(new Error(`interrupted by ${signal}`));
  process.on('SIGTERM', interrupt);
  process.on('SIGINT', interrupt);
  let resources: ReturnType<typeof ownership> | undefined;
  try {
    const host = rehearsal ? undefined : startHost(out, formal || load);
    host?.check([]);
    const fixture = await fixtureInput(opt.fixture, opt['fixture-sha256'], rehearsal);
    assert.equal(docker('image', 'inspect', '--format', '{{index .Config.Labels "org.opencontainers.image.revision"}}',
      opt['app-image']), fixture.commit, 'app image revision does not match the fixture');
    const binding = {revision: command('git', ['rev-parse', 'HEAD']), image: opt['app-image'], fixture: fixture.sha256, stageS: stageSHash};
    const windows: Result[] = opt.resume ? sessionInput(opt.resume, opt['resume-sha256']!, binding) : [];
    if (formal) selectRate(pending(windows).left, rate);
    const required = Math.ceil(2.5 * fixture.bytes + 50_000_000_000 + walBudget);
    if (host) diskHeadroom(host.dockerRoot, required);
    save('inputs.json', {app: opt['app-image'], fixture, stageS: opt['stage-s'], stageSHash, walBudget, required});
    resources = ownership();
    const verify = host?.verify ?? (() => {});
    const stack = await createStack(resources, fixture, opt['app-image'], verify, rehearsal ? 0 : required, controller.signal, !rehearsal);
    const nextDir = (name: string) => {
      const dir = join(out, name);
      mkdirSync(dir, {mode: 0o700});
      return dir;
    };
    const common = {stack, organization: fixture.organization, signal: controller.signal, walBudget, verify,
      resources, requireIdle: (ids: string[]) => host?.check(ids)};
    let summary: unknown;
    let report: unknown;
    let checkpoint: {binding: typeof binding; windows: Result[]} | undefined;
    if (!load) {
      for (const arm of rehearsal ? ['D0'] as const : ['D0', 'D1a', 'D2'] as const) {
        const dir = nextDir(arm);
        await onClone({...common, dir, arm, reserve: rehearsal ? 0 : undefined}, async (app, sql, _database, token, channels) => {
          if (!rehearsal) return;
          const body = await writeBodies(dir, 1);
          const address = docker('port', app, '8080/tcp');
          assert.match(address, /^127\.0\.0\.1:\d+$/);
          const [text] = JSON.parse(readFileSync(body.file, 'utf8')) as string[];
          const response = await fetch(`http://${address}/api/v1/orgs/${fixture.organization}/channels/${channels[0]}/messages`, {
            method: 'POST', headers: {'Content-Type': 'application/json', Authorization: `Bearer ${token}`},
            body: JSON.stringify({client_message_id: randomUUID(), body: text}), signal: AbortSignal.timeout(10_000),
          });
          assert.equal(response.status, 201, 'app-path Send failed');
          assert.equal(sql(`SELECT count(*) FROM message_search_terms WHERE organization_id='${fixture.organization}'
            AND message_id=(SELECT id FROM messages WHERE organization_id='${fixture.organization}' AND channel_id='${channels[0]}' ORDER BY seq DESC LIMIT 1);`),
          sql(`SELECT count(*) FROM fukulow_search_terms((SELECT body FROM messages WHERE organization_id='${fixture.organization}'
            AND channel_id='${channels[0]}' ORDER BY seq DESC LIMIT 1));`), 'term writer and SQL oracle differ');
        });
      }
      summary = {label, status: 'setup completed'};
    } else {
      assert.ok(host);
      docker('image', 'inspect', k6Image);
      const bodies = await writeBodies(out);
      save('bodies-meta.json', bodies);
      const execute = async (window: Window, duration: number) => {
        host.check([stack.db]);
        const dir = nextDir(`W-${window.rate}-${window.arm}-${window.repeat}`);
        windows.push(await measure({...common, dir, bodies: bodies.file, window, duration}));
      };
      if (!formal) {
        assert.ok(preflightRate === 50 || preflightRate === 250);
        for (const arm of ['D0', 'D1a', 'D2'] as const) await execute({rate: preflightRate, arm, repeat: 1}, preflightSeconds);
        summary = {label, status: 'timed preflight completed'};
      } else {
        assert.ok(stageS);
        for (const window of selectRate(pending(windows).left, rate)) await execute(window, seconds[window.rate]);
        let state = pending(windows);
        if (rate === undefined && state.left.length) {
          for (const window of state.left) await execute(window, seconds[window.rate]);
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
    }
    await resources.close();
    resources = undefined;
    if (report) save('report.json', report);
    if (checkpoint) save('windows.json', checkpoint);
    save('status.json', summary);
  } catch (error) {
    save('status.json', {label, status: 'INVALID', error: error instanceof Error ? error.message : String(error)});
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
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
