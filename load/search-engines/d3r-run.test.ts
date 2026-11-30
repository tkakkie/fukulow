import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { backfillRecord, evidence, rlsRecord } from './d3r.test.fixtures.ts';
import { hash } from './manifest.ts';
import { queries } from './queries.ts';
import { channel, org, uuid } from './seed.ts';
import { accepts, type Sample } from './d3r/acceptance.ts';
import { loadManifest } from './d3r/manifest.ts';
import { productionPath } from './d3r/path.ts';
import { claimFile, cleanUpRun, completeRun, discardRehearsalSnapshot, launchFile, measureBlocks, options, outputPath, processStart,
  recordedWarmup, rehearsalHandoff, resetMeasured, stagingDirectory, stopUnlessWhole, warmup, workerOptions, writeLaunch,
  type HandoffSteps } from './d3r/run.ts';
import { receiptFile, snapshotFile, snapshotIdentity } from './d3r/snapshot.ts';

test('a rehearsal stops at the first query block that is not fully sampled; the formal run keeps measuring', async () => {
  const sample = (query: string): Sample => ({query, n: 100, p50: 1, p95: 2, p99: 3,
    ...(accepts(query) ? {} : {outcomes: Array<string>(100).fill('search_query_too_short')})});
  const abortFirst = async (query: string) => query === 'ja1-frequent'
    ? {query, outcomes: [], sqlError: 'ERROR: canceling statement'} : sample(query);
  assert.equal(queries[0][0], 'ja1-frequent');
  let timed: string[] = [];
  const time = (fn: (query: string) => Promise<Sample>) => async (query: string) => { timed.push(query); return fn(query); };
  await assert.rejects(measureBlocks(queries, time(abortFirst), () => {}, true), /REHEARSAL \/ NON-EVALUATION INVALID: ja1-frequent/);
  assert.deepEqual(timed, ['ja1-frequent']);
  timed = [];
  const formal = await measureBlocks(queries, time(abortFirst), () => {}, false);
  assert.equal(formal.length, queries.length);
  assert.equal(timed.length, queries.length);
  timed = [];
  const slow = async (query: string) => ({...sample(query), p95: 5000, p99: 6000});
  assert.equal((await measureBlocks(queries, time(slow), () => {}, true)).length, queries.length);
  timed = [];
  const fewer = async (query: string) => query === queries[2][0] ? {...sample(query), n: 99} : sample(query);
  await assert.rejects(measureBlocks(queries, time(fewer), () => {}, true), /not fully sampled/);
  assert.equal(timed.length, 3);
});

test('the rehearsal handoff keeps both archives on success, as the formal run does, and deletes them on failure', async () => {
  const identity = {file: snapshotFile, systemIdentifier: '42', sha256: 'a'.repeat(64), bytes: 10} as const;
  const run = async (override: Partial<HandoffSteps> = {}, restored = '42') => {
    const calls: string[] = [];
    let started = false;
    const steps: HandoffSteps = {
      systemIdentifier: () => { calls.push('identity'); return started ? restored : '42'; },
      preserve: async id => { calls.push(`preserve ${id}`); return identity; },
      stop: () => { calls.push('stop'); },
      stage: async got => { calls.push(`stage ${got.sha256 === identity.sha256}`); return '/staged'; },
      start: async directory => { calls.push(`start ${directory}`); started = true; },
      discard: () => { calls.push('discard'); },
      ...override,
    };
    try {
      return {calls, result: await rehearsalHandoff(steps)};
    } catch (error) {
      return {calls, error};
    }
  };
  const ok = await run();
  assert.deepEqual(ok.result, identity);
  assert.deepEqual(ok.calls, ['identity', 'preserve 42', 'stop', 'stage true', 'start /staged', 'identity'],
    'the archives stay through the measured round; the worker deletes them before completing');
  const fail = (step: string) => async () => { throw new Error(`${step} failed`); };
  const verify = await run({preserve: fail('pg_verifybackup')});
  assert.match(String(verify.error), /pg_verifybackup failed/);
  assert.deepEqual(verify.calls, ['identity', 'discard']);
  const staging = await run({stage: fail('staging')});
  assert.match(String(staging.error), /staging failed/);
  assert.deepEqual(staging.calls.slice(-2), ['stop', 'discard']);
  const startup = await run({start: fail('restored startup')});
  assert.match(String(startup.error), /restored startup failed/);
  assert.equal(startup.calls.at(-1), 'discard');
  const other = await run({}, '43');
  assert.match(String(other.error), /Restored cluster identity differs/);
  assert.equal(other.calls.at(-1), 'discard');
  const both = await run({start: fail('restored startup'), discard: () => { throw new Error('unlink failed'); }});
  assert.ok(both.error instanceof AggregateError);
  assert.deepEqual(both.error.errors.map(String), ['Error: restored startup failed', 'Error: unlink failed']);
});

test('archive deletion attempts each copy on its own and reports every failure', {skip: process.getuid?.() === 0}, t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-discard-test-'));
  const staging = join(out, stagingDirectory);
  t.after(() => {
    chmodSync(out, 0o700);
    chmodSync(staging, 0o700);
    rmSync(out, {recursive: true, force: true});
  });
  mkdirSync(staging);
  writeFileSync(join(out, snapshotFile), 'original');
  writeFileSync(join(staging, snapshotFile), 'staged');
  chmodSync(out, 0o500);
  assert.throws(() => discardRehearsalSnapshot(out), error => error instanceof AggregateError && error.errors.length === 1 &&
    error.message.includes(join(out, snapshotFile)));
  assert.equal(existsSync(join(staging, snapshotFile)), false, 'the staged copy is deleted although the original failed');
  assert.equal(existsSync(join(out, snapshotFile)), true);
  writeFileSync(join(staging, snapshotFile), 'staged');
  chmodSync(staging, 0o500);
  assert.throws(() => discardRehearsalSnapshot(out), error => error instanceof AggregateError && error.errors.length === 2 &&
    error.message.includes(join(out, snapshotFile)) && error.message.includes(join(staging, snapshotFile)));
  chmodSync(out, 0o700);
  chmodSync(staging, 0o700);
  discardRehearsalSnapshot(out);
  assert.deepEqual(readdirSync(staging), []);
});

const undeletable = [
  {name: 'staged copy in a read-only directory', lock: (out: string) => chmodSync(join(out, stagingDirectory), 0o500),
    unlock: (out: string) => chmodSync(join(out, stagingDirectory), 0o700)},
  ...(process.platform === 'darwin' ? [{name: 'immutable source archive',
    lock: (out: string) => { execFileSync('chflags', ['uchg', join(out, snapshotFile)]); },
    unlock: (out: string) => { if (existsSync(join(out, snapshotFile))) execFileSync('chflags', ['nouchg', join(out, snapshotFile)]); }}] : []),
];
const archiveFixture = (prefix: string) => {
  const out = mkdtempSync(join(tmpdir(), prefix));
  mkdirSync(join(out, stagingDirectory));
  writeFileSync(join(out, snapshotFile), 'original');
  writeFileSync(join(out, stagingDirectory, snapshotFile), 'staged');
  return out;
};

test('a rehearsal deletes its archives before writing completed.json; a failed deletion fails the worker',
  {skip: process.getuid?.() === 0}, t => {
  const one = {...evidence(), formal: false, rounds: [evidence().rounds[0]]};
  const completion = {manifestHash: 'm', runKind: 'rehearsal'};
  const ok = archiveFixture('d3r-complete-test-');
  t.after(() => rmSync(ok, {recursive: true, force: true}));
  completeRun(ok, 'rehearsal', one, completion);
  assert.equal(existsSync(join(ok, snapshotFile)), false);
  assert.equal(existsSync(join(ok, stagingDirectory, snapshotFile)), false);
  assert.deepEqual(JSON.parse(readFileSync(join(ok, 'completed.json'), 'utf8')), completion);
  for (const {name, lock, unlock} of undeletable) {
    const out = archiveFixture('d3r-complete-test-');
    t.after(() => { unlock(out); rmSync(out, {recursive: true, force: true}); });
    lock(out);
    assert.throws(() => completeRun(out, 'rehearsal', one, completion), AggregateError, name);
    assert.equal(existsSync(join(out, 'completed.json')), false, `${name}: no completion, so the supervisor records the run invalid`);
  }
});

test('if the CLI still cannot delete a rehearsal archive, the published status never says valid or cleanupVerified',
  {skip: process.getuid?.() === 0}, t => {
  for (const {name, lock, unlock} of undeletable) {
    const out = archiveFixture('d3r-cleanup-test-');
    t.after(() => { unlock(out); rmSync(out, {recursive: true, force: true}); });
    writeFileSync(join(out, 'run-status.json'), JSON.stringify({manifestHash: 'm', valid: true, cleanupVerified: true, exitCode: 0}));
    writeFileSync(join(out, 'finished.json'), '{}');
    writeFileSync(join(out, 'summary.json'), '{}');
    lock(out);
    let clean: boolean | undefined;
    try {
      clean = cleanUpRun(out, 'rehearsal', false);
    } catch {
      // Removing the locked staging directory also fails; the status is already rewritten.
    }
    assert.notEqual(clean, true, name);
    assert.deepEqual(JSON.parse(readFileSync(join(out, 'run-status.json'), 'utf8')),
      {manifestHash: 'm', valid: false, cleanupVerified: false, exitCode: 1}, name);
    assert.equal(existsSync(join(out, 'finished.json')), false, name);
    assert.equal(existsSync(join(out, 'summary.json')), false, name);
  }
  const ok = archiveFixture('d3r-cleanup-test-');
  t.after(() => rmSync(ok, {recursive: true, force: true}));
  const status = JSON.stringify({manifestHash: 'm', valid: true, cleanupVerified: true, exitCode: 0});
  writeFileSync(join(ok, 'run-status.json'), status);
  assert.equal(cleanUpRun(ok, 'rehearsal', false), true);
  assert.deepEqual(readdirSync(ok), ['run-status.json']);
  assert.equal(readFileSync(join(ok, 'run-status.json'), 'utf8'), status);
});

test('a worker runs only for its own supervisor launch; inherited variables never pick its mode, source or output', () => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-worker-test-'));
  const repository = mkdtempSync(join(tmpdir(), 'd3r-worker-repo-'));
  let n = 0;
  const launched = (mode: Parameters<typeof writeLaunch>[1], from?: string) => {
    const out = join(dir, `out-${n++}`);
    mkdirSync(out);
    const {token} = writeLaunch(out, mode, from);
    return {out, env: {SEARCH_WORKER: '1', SEARCH_D3R_MODE: mode, SEARCH_D3R_OUT: out, SEARCH_D3R_LAUNCH: token,
      ...(from ? {SEARCH_D3R_FROM: from} : {})} as NodeJS.ProcessEnv};
  };
  const check = (env: NodeJS.ProcessEnv, argv: string[] = [], pid = process.pid) => workerOptions(env, argv, pid, repository);
  try {
    for (const mode of ['smoke', 'rehearsal', 'backfill-only'] as const) assert.equal(check(launched(mode).env).mode, mode);
    assert.equal(check(launched('formal', '/tmp/source').env).fromBackfill, '/tmp/source');
    const rehearsal = launched('rehearsal');
    assert.equal(JSON.parse(readFileSync(join(rehearsal.out, launchFile), 'utf8')).label, 'REHEARSAL / NON-EVALUATION');
    assert.throws(() => check(rehearsal.env, ['--rehearsal']), /CLI arguments/);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_MODE: 'formal', SEARCH_D3R_FROM: '/tmp/formal'}), /disagree/);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_FROM: '/tmp/formal'}), /disagree/);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_LAUNCH: 'stale'}), /own supervisor/);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_LAUNCH: undefined}), /own supervisor/);
    assert.throws(() => check(rehearsal.env, [], process.pid + 1), /own supervisor/);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_OUT: undefined}), /output directory/);
    const crowded = launched('rehearsal');
    writeFileSync(join(crowded.out, 'image.json'), '{}');
    assert.throws(() => check(crowded.env), /own supervisor/);
    const unmarked = join(dir, 'unmarked');
    mkdirSync(unmarked);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_OUT: unmarked}), /own supervisor/);
    const link = join(dir, 'link');
    symlinkSync(rehearsal.out, link);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_OUT: link}), /own supervisor/);
    const nested = join(dir, 'formal-artifact');
    mkdirSync(nested);
    writeFileSync(join(nested, 'run-status.json'), '{}');
    const child = join(nested, 'child');
    mkdirSync(child);
    const {token} = writeLaunch(child, 'rehearsal', undefined);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_OUT: child, SEARCH_D3R_LAUNCH: token}), /inside another run/);
    const inGit = join(repository, 'out');
    mkdirSync(inGit);
    assert.throws(() => check({...rehearsal.env, SEARCH_D3R_OUT: inGit}), /outside Git/);
    const forged = (mode: string, fromBackfill: string | null) => {
      const out = join(dir, `forged-${n++}`);
      mkdirSync(out);
      writeFileSync(join(out, launchFile), JSON.stringify({mode, label: null, fromBackfill, token: 't', supervisorPid: process.pid,
        supervisorStart: processStart(process.pid)}));
      return {SEARCH_D3R_MODE: mode, SEARCH_D3R_OUT: out, SEARCH_D3R_LAUNCH: 't', ...(fromBackfill ? {SEARCH_D3R_FROM: fromBackfill} : {})};
    };
    assert.throws(() => check(forged('cleanup', '/tmp/source')), /Invalid worker mode/);
    assert.throws(() => check(forged('rehearsal', '/tmp/formal')), /formal worker/);
    assert.throws(() => check(forged('formal', null)), /formal worker/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
    rmSync(repository, {recursive: true, force: true});
  }
});

test('a stale launch cannot be replayed: the worker claims it once and checks the supervisor start time', t => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-claim-test-'));
  const repository = mkdtempSync(join(tmpdir(), 'd3r-claim-repo-'));
  t.after(() => {
    rmSync(dir, {recursive: true, force: true});
    rmSync(repository, {recursive: true, force: true});
  });
  let n = 0;
  const launched = (startOf = processStart) => {
    const out = join(dir, `out-${n++}`);
    mkdirSync(out);
    const {token} = writeLaunch(out, 'formal', '/tmp/source', startOf);
    return {out, env: {SEARCH_WORKER: '1', SEARCH_D3R_MODE: 'formal', SEARCH_D3R_OUT: out, SEARCH_D3R_LAUNCH: token,
      SEARCH_D3R_FROM: '/tmp/source'} as NodeJS.ProcessEnv};
  };
  const first = launched();
  assert.equal(workerOptions(first.env, [], process.pid, repository).fromBackfill, '/tmp/source');
  assert.equal(JSON.parse(readFileSync(join(first.out, claimFile), 'utf8')).workerPid, process.pid);
  assert.throws(() => workerOptions(first.env, [], process.pid, repository), /own supervisor/,
    'a captured worker environment cannot start a second worker on the same launch');
  const raced = launched();
  writeFileSync(join(raced.out, claimFile), '{}', {flag: 'wx'});
  assert.throws(() => workerOptions(raced.env, [], process.pid, repository), /own supervisor/);
  const reused = launched(() => 'Sun Nov 22 01:00:00 2026');
  assert.throws(() => workerOptions(reused.env, [], process.pid, repository), /own supervisor/,
    'the same PID with another start time is a reused PID, not the supervisor');
  assert.throws(() => workerOptions(reused.env, [], process.pid, repository, () => ''), /own supervisor/);
  assert.equal(existsSync(join(reused.out, claimFile)), false);
});

test('inherited worker variables cannot turn --rehearsal into a formal worker inside a formal artifact', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-inherited-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const formal = join(dir, 'formal');
  const source = join(dir, 'backfill');
  mkdirSync(formal);
  mkdirSync(source);
  for (const file of ['image.json', 'manifest.json', 'run-status.json']) writeFileSync(join(formal, file), '{}');
  writeFileSync(join(source, receiptFile), '{}');
  const child = join(formal, 'empty');
  mkdirSync(child);
  const before = readdirSync(formal).sort();
  for (const argv of [['--rehearsal'], []]) {
    const run = spawn(process.execPath, [fileURLToPath(new URL('./d3r/run.ts', import.meta.url)), ...argv],
      {env: {...process.env, SEARCH_WORKER: '1', SEARCH_D3R_MODE: 'formal', SEARCH_D3R_FROM: source, SEARCH_D3R_OUT: child},
        stdio: ['ignore', 'pipe', 'pipe']});
    let stderr = '';
    run.stderr.on('data', data => { stderr += String(data); });
    const [code] = await once(run, 'close');
    assert.notEqual(code, 0);
    assert.match(stderr, argv.length ? /CLI arguments/ : /own supervisor/);
  }
  assert.deepEqual(readdirSync(child), []);
  assert.deepEqual(readdirSync(formal).sort(), before);
});

test('a failed rehearsal leaves its REHEARSAL launch marker and never a summary', {timeout: 20_000}, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'd3r-rehearsal-fail-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const out = join(dir, 'results');
  const calls = join(dir, 'calls');
  writeFileSync(join(dir, 'docker'), `#!${process.execPath}
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');
if (args[0] === 'image' || args[0] === 'pull') process.exit(1);
`, {mode: 0o700});
  const run = spawn(process.execPath, [fileURLToPath(new URL('./d3r/run.ts', import.meta.url)), '--rehearsal', `--out=${out}`],
    {env: {...process.env, PATH: `${dir}:${process.env.PATH}`, SEARCH_WORKER: '', SEARCH_D3R_MODE: 'formal'},
      stdio: ['ignore', 'pipe', 'pipe']});
  let stderr = '';
  run.stderr.on('data', data => { stderr += String(data); });
  const [code] = await once(run, 'close');
  assert.equal(code, 1, stderr);
  const launch = JSON.parse(readFileSync(join(out, launchFile), 'utf8'));
  assert.equal(launch.mode, 'rehearsal');
  assert.equal(launch.label, 'REHEARSAL / NON-EVALUATION');
  assert.equal(launch.fromBackfill, null);
  assert.equal(JSON.parse(readFileSync(join(out, 'run-status.json'), 'utf8')).valid, false);
  assert.equal(existsSync(join(out, 'summary.json')), false);
  assert.equal(existsSync(join(out, 'finished.json')), false);
  assert.ok(readFileSync(calls, 'utf8').includes('"pull"'), 'the worker started, so the launch marker admitted it');
});

test('five modes and output preflight can be checked without Docker', () => {
  assert.throws(() => options([]), /--from-backfill/);
  assert.deepEqual(options(['--from-backfill=/tmp/source', '--out=/tmp/next']),
    {mode: 'formal', output: '/tmp/next', fromBackfill: '/tmp/source'});
  assert.equal(options(['--cleanup', '--from-backfill=/tmp/source']).mode, 'cleanup');
  assert.throws(() => options(['--smoke', '--from-backfill=/tmp/source']));
  assert.throws(() => options(['--backfill-only', '--from-backfill=/tmp/source']));
  assert.equal(options(['--smoke']).mode, 'smoke');
  assert.equal(options(['--backfill-only']).mode, 'backfill-only');
  assert.equal(options(['--rehearsal']).mode, 'rehearsal');
  assert.throws(() => options(['--rehearsal', '--from-backfill=/tmp/source']));
  assert.throws(() => options(['--rehearsal', '--smoke']));
  assert.throws(() => options(['--smoke', '--backfill-only']));
  const dir = mkdtempSync(join(tmpdir(), 'd3r-output-test-'));
  try {
    const out = outputPath(join(dir, 'next'));
    assert.throws(() => outputPath(out, dir), /outside Git/);
    mkdirSync(out);
    assert.throws(() => outputPath(out), /already exists/);
    const broken = join(dir, 'broken');
    symlinkSync(join(dir, 'missing'), broken);
    assert.throws(() => outputPath(broken), /already exists/);
    const artifact = join(dir, 'artifact');
    mkdirSync(join(artifact, 'sub'), {recursive: true});
    writeFileSync(join(artifact, 'completed.json'), '{}');
    assert.throws(() => outputPath(join(artifact, 'sub', 'next')), /inside another run/);
    assert.throws(() => outputPath(join(artifact, 'next')), /inside another run/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});

test('each round creates a database from base before restart and warms each query in a fresh session', async () => {
  const setup: string[] = [];
  const sessions: string[][] = [];
  for (let i = 0; i < 3; i++) {
    await resetMeasured(sql => { setup.push(sql); return ''; }, async () => { setup.push('restart'); });
    await warmup(productionPath().page, [['a', '開'], ['b', '開発']], 1, async body => {
      const calls: string[] = [];
      sessions.push(calls);
      await body(async sql => {
        calls.push(sql);
        return sql.startsWith('BEGIN') ? [org(1), JSON.stringify([[channel(1, 0)], true]), '"開"'].join('\n') : '';
      });
    });
  }
  assert.deepEqual(setup, Array.from({length: 3}, () => ['CREATE DATABASE measured TEMPLATE base;', 'restart']).flat());
  assert.equal(sessions.length, 6);
  for (const [i, calls] of sessions.entries()) {
    assert.equal(calls.length, 3);
    assert.match(calls[0], /^PREPARE /);
    assert.ok(calls[1].includes(i % 2 === 0 ? "'開'" : "'開発'"));
    assert.equal(calls[2], 'COMMIT;');
  }
});

test('a warm-up pagination abort stops a rehearsal at that query; the formal run records it and keeps warming', async () => {
  const at = '2026-01-01T00:00:00.000000Z';
  let sessions: string[] = [];
  const open = async (body: (sql: (text: string) => Promise<string>) => Promise<void>) => {
    let query = '';
    await body(async sql => {
      if (sql.startsWith('BEGIN')) {
        query = sql.includes("'開発'") ? 'b' : 'a';
        sessions.push(query);
        return [org(1), JSON.stringify([[channel(1, 0)], true]), JSON.stringify('開発 API')].join('\n');
      }
      return sql.startsWith('EXECUTE') && query === 'a' ? `${uuid(2)}|${at}\n${uuid(2)}|${at}` : '';
    });
  };
  const querySet = [['a', '開'], ['b', '開発']] as const;
  await assert.rejects(warmup(productionPath().page, querySet, 2, open, true),
    /REHEARSAL \/ NON-EVALUATION INVALID: warm-up a: Search repeated a Message/);
  assert.deepEqual(sessions, ['a']);
  sessions = [];
  assert.deepEqual(await warmup(productionPath().page, querySet, 2, open),
    [1, 2].map(sweep => ({sweep, query: 'a', paginationError: 'Search repeated a Message or moved its cursor backwards'})));
  assert.deepEqual(sessions, ['a', 'b', 'a', 'b']);
});

test('a stopped rehearsal still writes its warm-up records, including the failing one', async t => {
  const at = '2026-01-01T00:00:00.000000Z';
  const open = async (body: (sql: (text: string) => Promise<string>) => Promise<void>) => {
    let query = '';
    await body(async sql => {
      if (sql.startsWith('BEGIN')) {
        query = sql.includes("'開発'") ? 'b' : 'a';
        return [org(1), JSON.stringify([[channel(1, 0)], true]), JSON.stringify('開発 API')].join('\n');
      }
      return sql.startsWith('EXECUTE') && query === 'b' ? `${uuid(2)}|${at}\n${uuid(2)}|${at}` : '';
    });
  };
  const dir = mkdtempSync(join(tmpdir(), 'd3r-warmup-test-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const querySet = [['a', '開'], ['b', '開発']] as const;
  const stopped = join(dir, 'stopped.json');
  await assert.rejects(recordedWarmup(stopped, productionPath().page, querySet, 2, open, true), /INVALID: warm-up b/);
  assert.deepEqual(JSON.parse(readFileSync(stopped, 'utf8')),
    [{sweep: 1, query: 'b', paginationError: 'Search repeated a Message or moved its cursor backwards'}]);
  const formal = join(dir, 'formal.json');
  const errors = await recordedWarmup(formal, productionPath().page, querySet, 2, open, false);
  assert.equal(errors.length, 2);
  assert.deepEqual(JSON.parse(readFileSync(formal, 'utf8')), errors);
});

test('a rehearsal stops at a restore drill or denial check that recorded a pagination error', () => {
  const e = evidence();
  stopUnlessWhole('restore drill', e.restore);
  stopUnlessWhole('denial checks', e.denials);
  const restore = evidence().restore;
  restore.complete[3].actors[1].paginationError = 'Search repeated a Message or moved its cursor backwards';
  assert.throws(() => stopUnlessWhole('restore drill', restore), /REHEARSAL \/ NON-EVALUATION INVALID: restore drill/);
  const checks = evidence().denials;
  checks.checks[2].paginationError = 'Search rejected a continuation';
  assert.throws(() => stopUnlessWhole('denial checks', checks), /denial checks recorded an error/);
  delete (checks.checks as unknown[])[2];
  assert.throws(() => stopUnlessWhole('denial checks', checks), /denial checks/);
  const source = readFileSync(new URL('./d3r/run.ts', import.meta.url), 'utf8');
  const worker = source.slice(source.indexOf('const restore = await restoreDrill'), source.indexOf('const {querySet} = conditions'));
  assert.match(worker, /restoreDrill\(records\.small\.termRows\);\n\s*if \(mode === 'rehearsal'\) stopUnlessWhole\('restore drill', restore\);/);
  assert.match(worker, /\}\);\n\s*if \(mode === 'rehearsal'\) stopUnlessWhole\('denial checks', accessChecks\);/);
});

for (const scenario of ['changed-before-hash', 'interrupted-during-hash', 'changed-after-hash'] as const) {
  test(`formal startup records invalid status and cleans staging when ${scenario}`, {timeout: 10_000}, async t => {
    const dir = mkdtempSync(join(tmpdir(), 'd3r-formal-test-'));
    t.after(() => rmSync(dir, {recursive: true, force: true}));
    const source = join(dir, 'preserved');
    const archive = join(source, snapshotFile);
    const out = join(dir, 'results');
    const staged = join(out, 'restore-snapshot');
    const extracting = join(dir, 'extraction-input');
    const hashing = join(dir, 'hashing');
    const preload = join(dir, 'hash-hook.mjs');
    const {sha256: manifestHash, frozen: {image, performance: {rows, restoreRows}}} = loadManifest();
    mkdirSync(source);
    writeFileSync(archive, 'original tar');
    const receipt = {manifestHash, snapshot: {file: snapshotFile, systemIdentifier: '123', ...await snapshotIdentity(archive)},
      records: {base: backfillRecord(rows), small: backfillRecord(restoreRows), denial: backfillRecord(20_011)}, rls: rlsRecord()};
    writeFileSync(join(source, receiptFile), JSON.stringify(receipt));
    writeFileSync(join(source, 'finished.json'), JSON.stringify({manifestHash, runKind: 'backfill-only',
      backfillReceiptHash: hash(JSON.stringify(receipt))}));
    writeFileSync(join(source, 'run-status.json'), JSON.stringify({manifestHash, valid: true, cleanupVerified: true}));
    if (scenario === 'changed-before-hash') writeFileSync(archive, 'modified tar');
    if (scenario === 'interrupted-during-hash') writeFileSync(preload, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { PassThrough } from 'node:stream';
fs.createReadStream = () => {
  fs.writeFileSync(${JSON.stringify(hashing)}, '');
  setInterval(() => {}, 1000);
  return new PassThrough();
};
syncBuiltinESMExports();
`);
    writeFileSync(join(dir, 'docker'), `#!${process.execPath}
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === 'image') {
  writeFileSync(${JSON.stringify(archive)}, 'modified tar');
  console.log('sha256:' + 'a'.repeat(64));
}
if (args[0] === 'run') {
  const mount = args.find(arg => arg.endsWith(',target=/backfill,readonly'));
  const directory = /^type=bind,"source=(.+)",target=/.exec(mount)[1];
  writeFileSync(${JSON.stringify(extracting)}, readFileSync(directory + '/${snapshotFile}'));
  process.exit(1);
}
`, {mode: 0o700});
    const child = spawn(process.execPath, [fileURLToPath(new URL('./d3r/run.ts', import.meta.url)),
      `--from-backfill=${source}`, `--out=${out}`], {env: {...process.env, PATH: `${dir}:${process.env.PATH}`,
      ...(scenario === 'interrupted-during-hash' ? {NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`} : {})},
      stdio: ['ignore', 'pipe', 'pipe']});
    t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM'); });
    const closed = once(child, 'close');
    let stdout = '', stderr = '';
    child.stdout.on('data', data => { stdout += String(data); });
    child.stderr.on('data', data => { stderr += String(data); });
    if (scenario === 'interrupted-during-hash') {
      while (!existsSync(hashing)) {
        t.signal.throwIfAborted();
        assert.equal(child.exitCode, null, stderr);
        await setTimeout(10);
      }
      assert.ok(existsSync(out));
      assert.ok(child.kill('SIGTERM'));
    }
    const exitCode = scenario === 'interrupted-during-hash' ? 143 : 1;
    assert.deepEqual(await closed, [exitCode, null], stderr);
    assert.match(stdout, /NOT EVALUATED/);
    const status = JSON.parse(readFileSync(join(out, 'run-status.json'), 'utf8'));
    assert.deepEqual(status, {manifestHash, valid: false, cleanupVerified: true, exitCode,
      ...(scenario === 'changed-after-hash' ? {image: {reference: image, id: 'sha256:' + 'a'.repeat(64)}} : {})});
    assert.equal(existsSync(staged), false);
    assert.equal(existsSync(join(out, 'summary.json')), false);
    if (scenario === 'changed-after-hash') {
      assert.equal(readFileSync(archive, 'utf8'), 'modified tar');
      assert.equal(readFileSync(extracting, 'utf8'), 'original tar');
    } else {
      assert.equal(existsSync(extracting), false);
      if (scenario === 'changed-before-hash') assert.match(stderr, /Backfill snapshot identity mismatch/);
    }
  });
}
