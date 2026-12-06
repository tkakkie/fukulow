import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { command, sleep, type Stack } from '../slice5/stack.ts';
import { buildReplayArm, verifyReplayArm } from './arm-provenance.ts';
import { config, type Arm } from './config.ts';
import { claimHost } from './host-lock.ts';
import { containerLogs } from './maintenance-log.ts';
import { scheduleExpirations, seedReclaim } from './reclaim-fixture.ts';
import { observeReclaim } from './reclaim-observation.ts';
import { calibrateReplay, type ReplayArm } from './replay-calibration.ts';
import { materializeReplay } from './replay-fixture.ts';
import { replayPoints } from './replay-schedule.ts';
import { archiveRuntime, armStack, requireLocalMac, roles } from './runner-stack.ts';
import { validateConfig } from './validate-config.ts';

const usage = 'Usage: node load/reactions-629/run.ts --calibrate --candidate <full git SHA>';

const errorMessage = (error: unknown) => {
  // Command arguments and stderr can contain disposable credentials.
  if (error && typeof error === 'object' && 'stderr' in error) return 'External command failed';
  return error instanceof Error ? error.message : 'Calibration failed';
};

async function main() {
  const [mode, option, candidate, ...extra] = process.argv.slice(2);
  if (mode !== '--calibrate' || option !== '--candidate' || !/^[a-f0-9]{40}$/.test(candidate ?? '') || extra.length)
    throw new Error(usage);
  if (candidate === config.replay.arms.B) throw new Error('Candidate must differ from the pinned baseline');
  const errors = validateConfig();
  if (errors.length) throw new Error(errors.join('\n'));
  const gitDir = command('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']);
  const runs = join(dirname(gitDir), 'runs');
  mkdirSync(runs, { recursive: true });
  const lock = join(runs, 'HOST-BUSY');
  const id = 'reactions-629-' + randomUUID().slice(0, 12);
  const release = claimHost(lock, id);
  let scratch: string | undefined;
  const cancelled = new AbortController();
  const interrupt = () => cancelled.abort(new Error('Calibration interrupted'));
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  try {
    requireLocalMac();
    const out = join(runs, id);
    mkdirSync(out, { mode: 0o700 });
    scratch = mkdtempSync(join(out, '.scratch-'));
    const save = (name: string, value: unknown) => writeFileSync(join(out, name + '.json'),
      JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
    const issues: string[] = [];
    save('configuration', { mode: 'untimed calibration', candidate, config });
    console.log(`Calibration evidence: runs/${id}`);
    const fixtureChecks = new Map<string, ReplayArm['fixture']['hashes']>();
    const builds = new Map<Arm, { build: ReturnType<typeof buildReplayArm>; source: string }>();
    for (const arm of ['B', 'A'] as const) {
      cancelled.signal.throwIfAborted();
      try {
        const build = buildReplayArm(arm, candidate);
        const source = join(scratch, 'source-' + arm);
        archiveRuntime(build.commit, source);
        builds.set(arm, { build, source });
        save(arm + '-build', build);
      } catch (error) {
        issues.push(`${arm} build: ${errorMessage(error)}`);
      }
    }

    for (const [arm, { build, source }] of builds) {
      for (const point of [...replayPoints, 'reclaim'] as const) {
        cancelled.signal.throwIfAborted();
        const name = arm + '-' + (point === 'reclaim' ? point : `${point.cell}-${point.reactors}`);
        const directory = join(scratch, name);
        mkdirSync(directory);
        let stack: Stack | undefined;
        try {
          stack = await armStack(arm, build, source, directory, id + '-' + name,
            point === 'reclaim' ? sql => seedReclaim(sql, arm) : undefined);
          const current = stack;
          if (point === 'reclaim') {
            save(name + '-provenance', verifyReplayArm(arm, candidate, build, current.app));
            const start = new Date(Date.now() + 1000).toISOString();
            scheduleExpirations(current.sql, start);
            const report = await observeReclaim(current, AbortSignal.any([cancelled.signal, AbortSignal.timeout(45000)]), true);
            save(name + '-visits', { start, ...report });
            if (report.sampleTimes.length !== 1 || report.faults.length) issues.push(name + ': no evidenced successful sweep');
          } else {
            const fixture = await materializeReplay(current, arm, point.cell, point.reactors);
            const compared = fixtureChecks.get(`${point.cell}-${point.reactors}`);
            if (compared && (compared.base !== fixture.hashes.base || compared.expansion !== fixture.hashes.expansion))
              issues.push(name + ': base or expansion differs between arms');
            fixtureChecks.set(`${point.cell}-${point.reactors}`, fixture.hashes);
            save(name + '-fixture', { checksums: fixture.hashes, channels: fixture.cases,
              overlayLabel: point.cell === 'f' ? config.replay.cells.f.checksumLabel : null });
            try {
              await primePurge(current, fixture, cancelled.signal);
            } catch (error) {
              issues.push(name + ': ' + errorMessage(error));
            }
            const purgerRole = arm === 'A' ? roles.purger : roles.api;
            const input: ReplayArm = { ...point, arm, candidate, build, stack: current, fixture, purgerRole };
            const faults = await calibrateReplay(input, (file, evidence) => save(name + '-' + file, evidence));
            issues.push(...faults.map(fault => name + ': ' + fault));
          }
        } catch (error) {
          issues.push(name + ': ' + errorMessage(error));
        } finally {
          if (stack) {
            try {
              save(name + '-server-log', await containerLogs(stack.app));
              save(name + '-postgres-log', await containerLogs(stack.db));
            } catch {
              issues.push(name + ': log capture failed');
            } finally {
              try { stack.down(); } catch { issues.push(name + ': stack cleanup failed'); }
            }
          }
        }
      }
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
  throw new Error('Built-in purger did not clear the calibration receipt');
}

await main().catch(error => {
  console.error(errorMessage(error));
  process.exitCode = 1;
});
