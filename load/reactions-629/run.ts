import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { command, sleep, type Stack } from '../slice5/stack.ts';
import type { Placement } from '../slice5/ubuntu-placement.ts';
import { buildReplayArm, verifyReplayArm } from './arm-provenance.ts';
import { boundedExec, commandBudget, observationFailure } from './bounded-exec.ts';
import { config, type Arm } from './config.ts';
import { requireSeparateGo } from './formal-approval.ts';
import { runFormalReplay } from './formal-run.ts';
import { claimHost } from './host-lock.ts';
import { hostProfile, type OpenHost } from './host-profile.ts';
import { macStability, requireLocalMacDocker } from './mac-stability.ts';
import { containerLogs } from './maintenance-log.ts';
import { scheduleExpirations, seedReclaim } from './reclaim-fixture.ts';
import { asyncReclaimSql, observeReclaim } from './reclaim-observation.ts';
import { calibrateReplay, type ReplayArm } from './replay-calibration.ts';
import { materializeReplay } from './replay-fixture.ts';
import { replayPoints } from './replay-schedule.ts';
import { archiveRuntime, armStack } from './runner-stack.ts';
import { validateStatementFixtureCommits } from './statement-fixture-provenance.ts';
import { ubuntuClaim } from './ubuntu-claim.ts';
import { readArmPlacement } from './ubuntu-placement.ts';
import { startRefillClient } from './ubuntu-refill.ts';
import { ubuntuStability } from './ubuntu-stability.ts';
import { validateConfig } from './validate-config.ts';

const usage = 'Usage: node load/reactions-629/run.ts --calibrate --candidate <full git SHA>\n' +
  '       node load/reactions-629/run.ts --formal-pr6 --candidate <full git SHA> --go <issue-comment-url>\n' +
  '       node load/reactions-629/run.ts --check-host --candidate <full git SHA>';
// The P-R3 write workload lands in a separate PR; until then --formal-pr3 cannot run (#629).
const pr3Disabled = '--formal-pr3 is disabled until the P-R3 write workload lands in its own PR (#629)';
const goLink = /^https:\/\/github\.com\/tkakkie\/fukulow\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/;

const errorMessage = (error: unknown) => {
  // Command arguments and stderr can contain disposable credentials.
  if (error && typeof error === 'object' && 'stderr' in error) return 'External command failed';
  return error instanceof Error ? error.message : 'Replay launcher failed';
};

async function main() {
  const [mode, option, candidate, goOption, go = '', ...extra] = process.argv.slice(2);
  if (mode === '--formal-pr3') throw new Error(pr3Disabled);
  const checkHost = mode === '--check-host';
  const suite = mode === '--formal-pr6' ? 'P-R6' : undefined;
  if (option !== '--candidate' || !/^[a-f0-9]{40}$/.test(candidate ?? '') ||
      !(suite ? goOption === '--go' && goLink.test(go) && extra.length === 0
        : (mode === '--calibrate' || checkHost) && goOption === undefined))
    throw new Error(usage);
  if (candidate === config.replay.arms.B) throw new Error('Candidate must differ from the pinned baseline');
  validateStatementFixtureCommits(candidate);
  const errors = validateConfig();
  if (errors.length) throw new Error(errors.join('\n'));
  const profile = hostProfile(process.platform);
  const ubuntu = profile.name === 'Ubuntu';
  if (checkHost && !ubuntu) throw new Error('--check-host requires the #796 Ubuntu profile');
  const gitArgs = ['rev-parse', '--path-format=absolute', '--git-common-dir'];
  const verifyClaim = () => ubuntuClaim();
  const launch = ubuntu ? verifyClaim() : undefined;
  const runs = launch ? dirname(launch.marker) : join(dirname(command('git', gitArgs)), 'runs');
  const openUbuntuHost = (stacks: Parameters<OpenHost>[0], budget: Parameters<OpenHost>[1]) => ubuntuStability(stacks, budget, verifyClaim);
  const openHost: OpenHost = ubuntu ? openUbuntuHost : macStability;
  const configuredOutput = process.env.FUKULOW_629_OUT ?? '';
  const id = ubuntu ? basename(configuredOutput)
    : 'reactions-629-' + (suite ? mode.slice('--formal-'.length) + '-' : '') + randomUUID().slice(0, 12);
  const out = join(runs, id);
  if (!ubuntu) mkdirSync(runs, { recursive: true });
  const release = ubuntu ? () => {} : claimHost(join(runs, 'HOST-BUSY'), id);
  let scratch: string | undefined;
  const cancelled = new AbortController();
  const signal = cancelled.signal;
  const interrupt = () => cancelled.abort(new Error('Replay launcher interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    if (suite) requireSeparateGo(runs, suite, go);
    if (checkHost) {
      const budget = commandBudget(signal);
      const arms = { A: candidate, B: config.replay.arms.B };
      for (const [arm, commit] of Object.entries(arms)) {
        const found = await boundedExec('git', ['--no-lazy-fetch', 'rev-parse', '--verify', commit + '^{commit}'], budget);
        if (found !== commit) throw new Error(`Arm ${arm} is not present as a local commit`);
      }
      const host = await openUbuntuHost([], budget);
      const boundary = await host.capturePoint(commandBudget(signal), 'start');
      const sample = await host.capture(commandBudget(signal));
      console.log(JSON.stringify({ profile, launch, arms, sample, boundary }, null, 2));
      if (!sample.quiet || !boundary.valid) throw new Error('Ubuntu was outside the preregistered host conditions');
      return;
    }
    if (ubuntu && (!/^reactions-629-[a-z0-9-]+$/.test(id) || configuredOutput !== resolve(out)))
      throw new Error('Set FUKULOW_629_OUT to the new launcher job output directly under the directory holding HOST-BUSY');
    if (!ubuntu) requireLocalMacDocker();
    mkdirSync(out, { mode: 0o700 });
    const working = mkdtempSync(join(out, '.scratch-'));
    scratch = working;
    const save = (name: string, value: unknown) => writeFileSync(join(out, name + '.json'),
      JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    const issues: string[] = [];
    save('configuration', { mode: suite ? 'formal' : 'untimed calibration', candidate, ...(suite && { suite, go }),
      hostProfile: profile, ...(launch && { launch }), config });
    console.log(`${suite ?? 'Calibration'} evidence: runs/${id}`);
    if (ubuntu) {
      try {
        const host = await openUbuntuHost([], commandBudget(signal));
        const boundary = await host.capturePoint(commandBudget(signal), 'start');
        const sample = await host.capture(commandBudget(signal));
        save('host-start', { ...sample, boundary });
        if (!sample.quiet || !boundary.valid) throw new Error('Ubuntu was outside the preregistered host conditions');
      } catch (error) {
        save('host-start-failure', observationFailure(error, signal));
        save(suite ? 'formal' : 'calibration', suite
          ? { status: 'INVALID', suite, go, issues: [errorMessage(error)] }
          : { completed: false, issues: [errorMessage(error)] });
        throw error;
      }
    }
    const fixtureChecks = new Map<string, ReplayArm['fixture']['hashes']>();
    const builds = new Map<Arm, { build: ReturnType<typeof buildReplayArm>; source: string }>();
    for (const arm of ['B', 'A'] as const) {
      signal.throwIfAborted();
      try {
        const build = buildReplayArm(arm, candidate, process.cwd(), ubuntu);
        const source = join(working, 'source-' + arm);
        archiveRuntime(build.commit, source, ubuntu);
        builds.set(arm, { build, source });
        save(arm + '-build', build);
      } catch (error) {
        issues.push(`${arm} build: ${errorMessage(error)}`);
      }
    }

    const withStack = async <T>(arm: Arm, label: string, run: (stack: ReplayArm['stack'], build: ReplayArm['build']) => Promise<T>) => {
      signal.throwIfAborted();
      const built = builds.get(arm);
      if (!built) throw new Error(`Missing replay build for arm ${arm}`);
      const { build, source } = built;
      const name = `${arm}-${label}`;
      const directory = join(working, name);
      mkdirSync(directory);
      const placement: Placement[] = [];
      const savePlacement = (entry: Placement) => {
        placement.push(entry);
        save(name + '-placement', placement);
      };
      if (ubuntu) verifyClaim();
      const stack = await armStack(arm, build, source, directory, id + '-' + name,
        label === 'reclaim' ? sql => seedReclaim(sql, arm) : undefined, ubuntu ? savePlacement : undefined);
      const clientName = ubuntu && label !== 'reclaim' ? id + '-' + name.toLowerCase() + '-refill' : undefined;
      try {
        signal.throwIfAborted();
        if (ubuntu && !/^http:\/\/127\.0\.0\.1:\d+$/.test(stack.base))
          throw new Error('Ubuntu requires the app port published on IPv4 loopback');
        const refillClient = clientName && await startRefillClient(stack, clientName, savePlacement, signal);
        const runtime = { ...stack, refillClient };
        const result = await run(runtime, build);
        if (ubuntu) {
          verifyClaim();
          const readback = await readArmPlacement([runtime], commandBudget(signal));
          save(name + '-placement-after', readback);
          if (readback.some(entry => entry.problem)) throw new Error('INVALID placement at arm teardown');
        }
        return result;
      } finally {
        try {
          save(name + '-server-log', await containerLogs(stack.app));
          save(name + '-postgres-log', await containerLogs(stack.db));
        } catch {
          issues.push(name + ': log capture failed');
        } finally {
          if (clientName) {
            try { await boundedExec('docker', ['rm', '-f', '-v', clientName], commandBudget()); }
            catch { issues.push(name + ': refill client cleanup failed'); }
          }
          try { stack.down(); } catch { issues.push(name + ': stack cleanup failed'); }
        }
      }
    };

    const withReplayArm = async <T>(arm: Arm, point: typeof replayPoints[number], run: (input: ReplayArm) => Promise<T>) => {
      const label = `${point.cell}-${point.reactors}`;
      const name = `${arm}-${label}`;
      return withStack(arm, label, async (stack, build) => {
        const fixture = await materializeReplay(stack, arm, point.cell, point.reactors);
        save(name + '-fixture', { checksums: fixture.hashes, channels: fixture.cases,
          overlayLabel: point.cell === 'f' ? config.replay.cells.f.checksumLabel : null });
        try {
          await primePurge(stack, fixture, signal);
        } catch (error) {
          if (suite === 'P-R6') throw error;
          issues.push(name + ': ' + errorMessage(error));
        }
        return run({ ...point, arm, candidate, build, stack, fixture });
      });
    };

    const reclaim = async (arm: Arm) => {
      try {
        return await withStack(arm, 'reclaim', async (stack, build) => {
          const name = arm + '-reclaim';
          save(name + '-provenance', verifyReplayArm(arm, candidate, build, stack.app));
          const verification = scheduleExpirations(stack.sql);
          save(name + '-verification', verification);
          if (verification.status === 'INVALID') {
            issues.push(name + ': ' + verification.reason);
            return verification.status;
          }
          const { start } = verification;
          const calibration = suite === undefined;
          const startMs = Date.parse(start);
          const observation = async () => {
            await sleep(Math.max(0, startMs - Date.now()));
            const duration = calibration ? 45000 : Math.max(0, startMs + config.reclaim.durationSeconds * 1000 - Date.now());
            return observeReclaim({ app: stack.app, sql: query => asyncReclaimSql(stack, query) },
              AbortSignal.any([signal, AbortSignal.timeout(duration)]), calibration, start);
          };
          const report = await observation();
          save(name + '-visits', { start, ...report });
          signal.throwIfAborted();
          if (calibration && (report.sampleTimes.length !== 1 || report.faults.length))
            issues.push(name + ': no evidenced successful sweep');
          return report.verdict?.status ?? ('INVALID' as const);
        });
      } catch (error) {
        issues.push(arm + '-reclaim: ' + errorMessage(error));
        return 'INVALID' as const;
      }
    };

    if (suite) {
      const status = await runFormalReplay(go, withReplayArm, save, signal, issues, openHost);
      if (status !== 'PASS') process.exitCode = 1;
      return;
    }

    for (const arm of builds.keys()) {
      for (const point of replayPoints) {
        signal.throwIfAborted();
        const label = `${point.cell}-${point.reactors}`;
        const name = `${arm}-${label}`;
        try {
          await withReplayArm(arm, point, async input => {
            const { hashes } = input.fixture;
            const compared = fixtureChecks.get(label);
            if (compared && (compared.base !== hashes.base || compared.expansion !== hashes.expansion))
              issues.push(name + ': base or expansion differs between arms');
            fixtureChecks.set(label, hashes);
            const faults = await calibrateReplay(input, (file, evidence) => save(name + '-' + file, evidence));
            issues.push(...faults.map(fault => name + ': ' + fault));
          });
        } catch (error) {
          issues.push(name + ': ' + errorMessage(error));
        }
      }
      await reclaim(arm);
    }
    save('calibration', { completed: issues.length === 0, issues });
    if (issues.length) process.exitCode = 1;
  } finally {
    process.removeListener('SIGINT', interrupt);
    process.removeListener('SIGTERM', interrupt);
    try {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    } finally {
      release();
    }
  }
}

async function primePurge(stack: Stack, fixture: ReplayArm['fixture'], signal: AbortSignal) {
  const { organization } = fixture;
  const actor = fixture.subscribers[0][0];
  const channel = fixture.cases[0].id;
  const key = randomUUID();
  stack.sql(`INSERT INTO operation_receipts (organization_id,actor,operation_id,kind,channel_id,target_id,
    intent_digest,outcome_version,outcome_deleted,outcome_event_seq,created_at)
    VALUES ('${organization}','${actor}','${key}','move','${channel}','${actor}',sha256('probe'::bytea),1,false,1,now()-interval '8 days');`);
  for (let attempt = 0; attempt < 20; attempt++) {
    signal.throwIfAborted();
    if (stack.sql(`SELECT count(*) FROM operation_receipts WHERE organization_id='${organization}' AND operation_id='${key}';`) === '0') {
      stack.sql('CHECKPOINT;');
      await sleep(5000);
      return;
    }
    await sleep(1000);
  }
  throw new Error('Built-in purger did not clear the probe receipt');
}

await main().catch(error => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
