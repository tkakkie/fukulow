import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { command, sleep, type Stack } from '../slice5/stack.ts';
import { buildReplayArm, verifyReplayArm } from './arm-provenance.ts';
import { config, type Arm } from './config.ts';
import { requireSeparateGo } from './formal-approval.ts';
import { runFormalReplay, runFormalWrites } from './formal-run.ts';
import { claimHost } from './host-lock.ts';
import { containerLogs } from './maintenance-log.ts';
import { scheduleExpirations, seedReclaim } from './reclaim-fixture.ts';
import { asyncReclaimSql, observeReclaim } from './reclaim-observation.ts';
import { calibrateReplay, type ReplayArm } from './replay-calibration.ts';
import { materializeReplay } from './replay-fixture.ts';
import { replayPoints } from './replay-schedule.ts';
import { archiveRuntime, armStack, requireLocalMac } from './runner-stack.ts';
import { validateConfig } from './validate-config.ts';
import { seedWriteTraffic } from './write-fixture.ts';
import { judgeWriteLatency } from './write-latency.ts';
import { prepareWriteWorkload, type WriteSamples } from './write-workload.ts';

const usage = 'Usage: node load/reactions-629/run.ts --calibrate --candidate <full git SHA>\n' +
  '       node load/reactions-629/run.ts --formal-pr6 --candidate <full git SHA> --go <issue-comment-url>\n' +
  '       node load/reactions-629/run.ts --formal-pr3 --candidate <full git SHA> --go <issue-comment-url>';
const goLink = /^https:\/\/github\.com\/tkakkie\/fukulow\/issues\/[1-9]\d*#issuecomment-[1-9]\d*$/;

const errorMessage = (error: unknown) => {
  // Command arguments and stderr can contain disposable credentials.
  if (error && typeof error === 'object' && 'stderr' in error) return 'External command failed';
  return error instanceof Error ? error.message : 'Replay launcher failed';
};

async function main() {
  const [mode, option, candidate, goOption, go = '', ...extra] = process.argv.slice(2);
  const suite = mode === '--formal-pr6' ? 'P-R6' : mode === '--formal-pr3' ? 'P-R3' : undefined;
  if (option !== '--candidate' || !/^[a-f0-9]{40}$/.test(candidate ?? '') ||
      !(suite ? goOption === '--go' && goLink.test(go) && extra.length === 0
        : mode === '--calibrate' && goOption === undefined))
    throw new Error(usage);
  if (candidate === config.replay.arms.B) throw new Error('Candidate must differ from the pinned baseline');
  const errors = validateConfig();
  if (errors.length) throw new Error(errors.join('\n'));
  const gitDir = command('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const runs = join(dirname(gitDir), 'runs');
  mkdirSync(runs, { recursive: true });
  const lock = join(runs, 'HOST-BUSY');
  const id = 'reactions-629-' + (suite ? mode.slice('--formal-'.length) + '-' : '') + randomUUID().slice(0, 12);
  const release = claimHost(lock, id);
  let scratch: string | undefined;
  const cancelled = new AbortController();
  const signal = cancelled.signal;
  const interrupt = () => cancelled.abort(new Error('Replay launcher interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    if (suite) requireSeparateGo(runs, suite, go);
    requireLocalMac();
    const out = join(runs, id);
    mkdirSync(out, { mode: 0o700 });
    const working = mkdtempSync(join(out, '.scratch-'));
    scratch = working;
    const save = (name: string, value: unknown) => writeFileSync(join(out, name + '.json'),
      JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    const issues: string[] = [];
    save('configuration', { mode: suite ? 'formal' : 'untimed calibration', candidate, ...(suite && { suite, go }), config });
    console.log(`${suite ?? 'Calibration'} evidence: runs/${id}`);
    const fixtureChecks = new Map<string, ReplayArm['fixture']['hashes']>();
    const builds = new Map<Arm, { build: ReturnType<typeof buildReplayArm>; source: string }>();
    for (const arm of ['B', 'A'] as const) {
      signal.throwIfAborted();
      try {
        const build = buildReplayArm(arm, candidate);
        const source = join(working, 'source-' + arm);
        archiveRuntime(build.commit, source);
        builds.set(arm, { build, source });
        save(arm + '-build', build);
      } catch (error) {
        issues.push(`${arm} build: ${errorMessage(error)}`);
      }
    }

    const withStack = async <T>(arm: Arm, label: string, run: (stack: Stack, build: ReplayArm['build']) => Promise<T>) => {
      signal.throwIfAborted();
      const built = builds.get(arm);
      if (!built) throw new Error(`Missing replay build for arm ${arm}`);
      const { build, source } = built;
      const name = `${arm}-${label}`;
      const directory = join(working, name);
      mkdirSync(directory);
      const stack = await armStack(arm, build, source, directory, id + '-' + name,
        label === 'reclaim' ? sql => seedReclaim(sql, arm) : undefined);
      try {
        signal.throwIfAborted();
        return await run(stack, build);
      } finally {
        try {
          save(name + '-server-log', await containerLogs(stack.app));
          save(name + '-postgres-log', await containerLogs(stack.db));
        } catch {
          issues.push(name + ': log capture failed');
        } finally {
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

    const writes: Partial<Record<Arm, WriteSamples>> = {};
    const reclaim = async (arm: Arm) => {
      try {
        return await withStack(arm, 'reclaim', async (stack, build) => {
          const name = arm + '-reclaim';
          save(name + '-provenance', verifyReplayArm(arm, candidate, build, stack.app));
          let traffic: Awaited<ReturnType<typeof prepareWriteWorkload>> | undefined;
          if (suite === 'P-R3') {
            try {
              traffic = await prepareWriteWorkload(stack.base, seedWriteTraffic(stack, arm), arm, signal);
            } catch (error) {
              issues.push(name + ': ' + errorMessage(error));
            }
          }
          try {
            const verification = scheduleExpirations(stack.sql);
            save(name + '-verification', verification);
            if (verification.status === 'INVALID') {
              issues.push(name + ': ' + verification.reason);
              return verification.status;
            }
            if (suite === 'P-R3' && !traffic) return 'INVALID' as const;
            const { start } = verification;
            const calibration = suite === undefined;
            const startMs = Date.parse(start);
            const observation = async () => {
              await sleep(Math.max(0, startMs - Date.now()));
              const duration = calibration ? 45000 : Math.max(0, startMs + config.reclaim.durationSeconds * 1000 - Date.now());
              return observeReclaim({ app: stack.app, sql: query => asyncReclaimSql(stack, query) },
                AbortSignal.any([signal, AbortSignal.timeout(duration)]), calibration, start);
            };
            const [report, workload] = await Promise.allSettled([observation(), traffic?.run(start)]);
            if (workload.status === 'fulfilled' && workload.value) {
              writes[arm] = workload.value;
              save(name + '-writes', workload.value);
            } else if (workload.status === 'rejected') {
              issues.push(name + ': ' + errorMessage(workload.reason));
            }
            if (report.status === 'rejected') throw report.reason;
            save(name + '-visits', { start, ...report.value });
            signal.throwIfAborted();
            if (calibration && (report.value.sampleTimes.length !== 1 || report.value.faults.length))
              issues.push(name + ': no evidenced successful sweep');
            return report.value.verdict?.status ?? ('INVALID' as const);
          } finally {
            traffic?.close();
          }
        });
      } catch (error) {
        issues.push(arm + '-reclaim: ' + errorMessage(error));
        return 'INVALID' as const;
      }
    };

    if (suite) {
      const status = suite === 'P-R6'
        ? await runFormalReplay(go, withReplayArm, save, signal, issues)
        : await runFormalWrites(go, reclaim, () => {
          const latency = judgeWriteLatency(writes);
          save('write-latency', latency);
          return latency.status;
        }, save, issues);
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
