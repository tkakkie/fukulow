import assert from 'node:assert/strict';
import childProcess, { type ChildProcessWithoutNullStreams, type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { buildReplayArm } from './arm-provenance.ts';
import { commandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import { binarySha256, candidate, mockArmRuntime } from './fixtures/arm-runtime.ts';
import { observation } from './fixtures/statement-observation.ts';
import { macStability } from './mac-stability.ts';
import { waitForQuietHost, type HostEvidence } from './quiet-wait.ts';
import type { ReplayArm } from './replay-calibration.ts';
import { prepareReplayBlock } from './replay-preflight.ts';
import { runReplaySuite } from './replay-runner.ts';
import { timedBlock } from './timed-block.ts';

const { maxQuietWaitMs, settleMs } = config.replay.stabilization;
const shortMs = 750;
const stack = { app: 'app-id', db: 'db-id', network: 'replay', base: 'http://unused' };
const dockerInfo = { NCPU: 10, MemTotal: 20_965_158_912, OperatingSystem: 'Docker Desktop' };
const thermal = 'Thermal_Level = 0\nPerformance_Level = 0\nCPU_Speed_Limit = 100\nCPU_Scheduler_Limit = 100';
const spawn = childProcess.spawn;
const print = (output: string, options: SpawnOptions) => spawn('/usr/bin/printf', ['%s', output], options);

function fakeClock(advance: (now: number, ms: number) => number = (now, ms) => now + ms) {
  let now = 0;
  return { now: () => now, delay: async (ms: number) => { now = advance(now, ms); } };
}

function mockHostCommands(t: TestContext,
  replace: (file: string, args: string[], options: SpawnOptions) => ReturnType<typeof spawn> | undefined) {
  const mocked = t.mock.method(childProcess, 'spawn', (file: string, args: string[], options: SpawnOptions) => {
    const replacement = replace(file, args, options);
    if (replacement) return replacement;
    if (file === 'docker' && args[0] === 'info') return print(JSON.stringify(dockerInfo), options);
    if (file === 'docker' && args[0] === 'ps') return print(`${stack.app}\n${stack.db}\n`, options);
    if (file === '/bin/ps') return print(`1 0 0.0 launchd\n`, options);
    assert.equal(file, '/usr/bin/pmset');
    return print(thermal, options);
  });
  const load = t.mock.method(os, 'loadavg', () => [0, 0, 0]);
  syncBuiltinESMExports();
  t.after(() => {
    mocked.mock.restore();
    load.mock.restore();
    syncBuiltinESMExports();
  });
}

function live(pid: number) {
  try {
    process.kill(pid, 0);
    // Linux containers can leave a killed orphan in the process table until PID 1 reaps it.
    return process.platform !== 'linux' || !readFileSync(`/proc/${pid}/stat`, 'utf8').includes(') Z ');
  } catch (error) {
    if (['ESRCH', 'ENOENT'].includes((error as NodeJS.ErrnoException).code ?? '')) return false;
    throw error;
  }
}

function hangingCommand(t: TestContext, { withDescendant = false, ready = () => {} } = {}) {
  const pids = new Set<number>();
  let started = false;
  const cleanup = () => {
    for (const pid of pids) {
      if (!live(pid)) continue;
      try { process.kill(pid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }
  };
  t.after(cleanup);
  return {
    start(options: SpawnOptions) {
      const hang = `process.on('SIGTERM', () => {});
        process.stderr.write(String(process.pid) + '\\n');
        setInterval(() => {}, 1000);`;
      const script = withDescendant ? `process.on('SIGTERM', () => {});
        require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(hang)}], { stdio: 'inherit' });
        setInterval(() => {}, 1000);` : hang;
      const child = spawn(process.execPath, ['-e', script], options) as ChildProcessWithoutNullStreams;
      assert.ok(child.pid);
      pids.add(child.pid);
      let message = '';
      child.stderr.on('data', chunk => {
        message += chunk;
        if (started || !message.includes('\n')) return;
        pids.add(Number(message.trim()));
        started = true;
        ready();
      });
      // Ensure a broken timeout fails the test rather than leaving its children running.
      const watchdog = setTimeout(cleanup, 4_000);
      child.once('close', () => clearTimeout(watchdog));
      return child;
    },
    async assertStopped() {
      assert.equal(started, true, 'the hanging child must have entered its signal handler setup');
      assert.equal(pids.size, withDescendant ? 2 : 1);
      const until = performance.now() + 1_000;
      while ([...pids].some(live) && performance.now() < until) await delay(10);
      assert.deepEqual([...pids].filter(live), []);
    },
  };
}

function replayEvidence() {
  const saved = new Map<string, unknown>();
  return { saved, save: (file: string, value: unknown) => { saved.set(file, structuredClone(value)); } };
}

test('a hung host-sample command invalidates the run and kills descendants holding its pipes', async t => {
  const hang = hangingCommand(t, { withDescendant: true });
  mockHostCommands(t, (file, _args, options) => file === '/usr/bin/pmset' ? hang.start(options) : undefined);
  const host = await macStability([stack], commandBudget());
  const { saved, save } = replayEvidence();
  const clock = fakeClock(() => maxQuietWaitMs - shortMs);
  await assert.rejects(runReplaySuite(async () => {
    await waitForQuietHost(host, evidence => save('host', evidence), {}, clock);
    assert.fail('Timed section ran');
  }, save, macStability), /Command timed out: \/usr\/bin\/pmset -g therm/);
  assert.equal((saved.get('results') as { status: string }).status, 'INVALID');
  const { before, quietWait } = saved.get('host') as HostEvidence;
  assert.deepEqual(before, []);
  assert.equal(quietWait.boundHit, true);
  assert.equal(quietWait.failure?.command, '/usr/bin/pmset -g therm');
  await hang.assertStopped();
});

test('a late host capture uses the remaining wait and retains the preceding sample', async t => {
  const hang = hangingCommand(t);
  let captures = 0;
  mockHostCommands(t, (file, args, options) =>
    file === 'docker' && args[0] === 'ps' && ++captures === 2 ? hang.start(options) : undefined);
  const host = await macStability([stack], commandBudget());
  const { saved, save } = replayEvidence();
  const clock = fakeClock(now => now === 0 ? settleMs : maxQuietWaitMs - shortMs);
  await assert.rejects(runReplaySuite(async () => {
    await waitForQuietHost(host, evidence => save('host', evidence), {}, clock);
    assert.fail('Timed section ran');
  }, save, macStability), /Command timed out: docker ps/);
  assert.equal((saved.get('results') as { status: string }).status, 'INVALID');
  const { before, quietWait } = saved.get('host') as HostEvidence;
  assert.deepEqual(before.map(sample => sample.quiet), [true]);
  assert.equal(quietWait.boundHit, true);
  assert.match(quietWait.failure?.command ?? '', /^docker ps/);
  await hang.assertStopped();
});

test('aborting a running host command saves cancellation evidence without marking the bound hit', async t => {
  const controller = new AbortController();
  const hang = hangingCommand(t, { ready: () => controller.abort() });
  mockHostCommands(t, (file, _args, options) => file === '/usr/bin/pmset' ? hang.start(options) : undefined);
  const host = await macStability([stack], commandBudget());
  const { saved, save } = replayEvidence();
  await assert.rejects(runReplaySuite(async () => {
    await waitForQuietHost(host, evidence => save('host', evidence), { signal: controller.signal }, fakeClock());
    assert.fail('Timed section ran');
  }, save, macStability, controller.signal), /Command aborted: \/usr\/bin\/pmset/);
  assert.equal((saved.get('results') as { status: string }).status, 'INVALID');
  const { before, quietWait } = saved.get('host') as HostEvidence;
  assert.deepEqual(before, []);
  assert.equal(quietWait.boundHit, false);
  assert.equal(quietWait.failure?.kind, 'aborted');
  assert.equal(quietWait.failure?.command, '/usr/bin/pmset -g therm');
  await hang.assertStopped();
});

test('a command exit saves its failure without marking the quiet-wait bound hit', async t => {
  mockHostCommands(t, (file, _args, options) => file === '/usr/bin/pmset'
    ? spawn(process.execPath, ['-e', 'process.exit(7)'], options) : undefined);
  const host = await macStability([stack], commandBudget());
  const { saved, save } = replayEvidence();
  await assert.rejects(runReplaySuite(async () => {
    await waitForQuietHost(host, evidence => save('host', evidence), {}, fakeClock());
    assert.fail('Timed section ran');
  }, save, macStability), /Command failed \(7\): \/usr\/bin\/pmset/);
  assert.equal((saved.get('results') as { status: string }).status, 'INVALID');
  const { quietWait } = saved.get('host') as HostEvidence;
  assert.equal(quietWait.boundHit, false);
  assert.equal(quietWait.failure?.kind, 'error');
});

test('a hung preflight Session recheck poll uses the remaining SQL budget and invalidates the run', async t => {
  const hang = hangingCommand(t);
  const observed = JSON.stringify({ ...observation('B'), privileged: true });
  const id = 'd'.repeat(64);
  const network = { NetworkID: 'fixture', Aliases: ['db'] };
  mockArmRuntime(t, (args, query) => {
    if (args[0] === 'container') {
      if (args[3] !== '{{json .}}') {
        return JSON.stringify({ id, image: 'sha256:' + 'b'.repeat(64), startedAt: '2026-12-06T00:00:00Z', running: true });
      }
      const isDb = args[4] === stack.db;
      return JSON.stringify({ Id: isDb ? stack.db : id, State: { Running: true },
        Config: { Env: isDb ? [] : ['DATABASE_URL=postgres://api@db/fukulow'] },
        NetworkSettings: { Networks: { replay: network } } });
    }
    if (args[2] === 'sha256sum') return binarySha256 + '  /proc/1/exe';
    assert.match(query, /pg_stat_statements/);
    return observed;
  });
  const sqlTimeouts: number[] = [];
  mockHostCommands(t, (file, args, options) => {
    if (args[0] !== 'exec') return;
    assert.equal(file, 'docker');
    assert.equal(args[1], '-e');
    assert.deepEqual(args.slice(3), ['-i', stack.db, 'psql', '-XqAt', '-w', '-v', 'ON_ERROR_STOP=1',
      '-h', '/var/run/postgresql', '-U', 'observer', '-d', 'fukulow']);
    const timeout = /^PGOPTIONS=-c statement_timeout=(\d+)$/.exec(args[2]);
    assert.ok(timeout);
    sqlTimeouts.push(Number(timeout[1]));
    return sqlTimeouts.length === 1 ? print(observed, options) : hang.start(options);
  });
  const { saved, save } = replayEvidence();
  const preflight = await prepareReplayBlock({ arm: 'B', candidate, build: buildReplayArm('B', candidate), stack, cell: 'a',
    fixture: { base: '1'.repeat(64) }, observerRole: 'observer', refillRole: 'refill', purgerRole: 'purger' },
  evidence => save('preflight', evidence));
  const host = await macStability([stack], commandBudget());
  const clock = fakeClock(() => maxQuietWaitMs - shortMs);
  await assert.rejects(runReplaySuite(async () => {
    await waitForQuietHost(host, evidence => save('host', evidence), { sessionRecheckCalls: preflight.sessionRecheckCalls }, clock);
    assert.fail('Timed section ran');
  }, save, macStability), /Command timed out: docker exec.*psql/);
  assert.equal((saved.get('results') as { status: string }).status, 'INVALID');
  assert.deepEqual(sqlTimeouts, [maxQuietWaitMs, shortMs]);
  assert.ok(saved.has('preflight'));
  const { before, quietWait, sessionWindow } = saved.get('host') as HostEvidence;
  assert.deepEqual(before, []);
  assert.equal(sessionWindow, undefined);
  assert.equal(quietWait.boundHit, true);
  assert.match(quietWait.failure?.command ?? '', /docker exec.*psql/);
  await hang.assertStopped();
});

test('a hung end-of-block capture leaves the timed samples and bracket in INVALID run evidence', async t => {
  const hang = hangingCommand(t);
  let postCapture = false;
  mockHostCommands(t, (file, args, options) =>
    postCapture && file === 'docker' && args[0] === 'info' ? hang.start(options) : undefined);
  mockArmRuntime(t, (_args, query) => {
    assert.match(query, /EXPLAIN/);
    return '[]';
  });
  t.mock.method(globalThis, 'fetch', async () => new Response('{"events":[]}'));

  const host = await macStability([stack], commandBudget());
  const snapshot = (atMs: number) => ({ instance: 'fixture', dbid: 1, atMs,
    snapshot: { entries: [], statementsReset: null, databaseReset: null, dealloc: 0, maintenanceResets: {} } });
  const before = snapshot(1), after = snapshot(2);
  let bracketClosed = false;
  const preflight: Awaited<ReturnType<typeof prepareReplayBlock>> = {
    assertLoggingOff() {}, sessionRecheckCalls: async () => 0,
    before: () => before,
    after: () => { bracketClosed = true; return after; },
    judge: () => assert.fail('Post-capture failure should stop bracket judging'),
    judgeIntervals: () => assert.fail('REST has one timed bracket'),
  };
  const input: ReplayArm = { arm: 'B', cell: 'a', reactors: 0, candidate, build: buildReplayArm('B', candidate),
    stack: stack as ReplayArm['stack'], fixture: { organization: 'org', subscribers: [['member', '1']], tokens: [],
      generation: 'fixture', cases: [], hashes: { base: 'fixture' } } };
  const channel = { name: '100k', id: 'channel', base: 0, tail: 0 };
  const { saved, save } = replayEvidence();
  await assert.rejects(runReplaySuite(async () => {
    await timedBlock(input, { label: '100k', surface: 'rest-50', page: () => ({ channel, surface: 'rest-50',
      limit: 50, afterSeq: 0, depth: 0 }) }, 0, preflight, {
      name: 'Mac',
      capture(budget) {
        if (!bracketClosed) return host.capture(budget);
        postCapture = true;
        return host.capture({ ...budget, deadline: budget.now() + shortMs });
      },
    }, save, evidence => save('host', evidence));
    assert.fail('Replay continued after block-end failure');
  }, save, macStability), /Command timed out: docker info/);
  assert.equal((saved.get('results') as { status: string }).status, 'INVALID');
  const evidence = saved.get('host') as HostEvidence;
  assert.equal(evidence.before.length, config.replay.stabilization.quietSamples);
  assert.equal(evidence.quietWait.boundHit, false);
  assert.equal(evidence.afterFailure?.kind, 'timeout');
  assert.match(evidence.afterFailure?.command ?? '', /^docker info/);
  assert.equal((saved.get('samples') as unknown[]).length, config.replay.timedRequestsPerBlock);
  const bracket = saved.get('bracket') as { startMs: number; endMs: number; before: unknown; after: unknown };
  assert.ok(bracket.startMs > 0 && bracket.endMs >= bracket.startMs);
  assert.deepEqual([bracket.before, bracket.after], [before, after]);
  await hang.assertStopped();
});
