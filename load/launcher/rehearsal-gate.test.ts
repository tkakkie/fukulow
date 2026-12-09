import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test, { type TestContext } from 'node:test';
import { diagnosticCommit } from '../move/diagnostic-mode.ts';
import { launch, type Deps } from './launcher.ts';
import { parseQueue, type Job, type Queue } from './queue.ts';
import { rehearsalProblem } from './rehearsal-gate.ts';

const commit = '9cb1f78c938b72657fe91177f43ca34f65015857';
const finished = '2026-11-29T01:00:00.000Z';
const status = {
  mode: 'rehearsal', outcome: 'success', evidence: false, summaryFailed: false, sampling: true, finished,
  complete: ['D-100-r1-baseline', 'D-100-r1-move'],
  checks: [{ name: 'Diagnostic capture complete', passed: true, detail: '' }],
};

const read = (path: string) => {
  try { return readFileSync(path, 'utf8'); } catch { return null; }
};

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'launcher-rehearsal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const makeJob = (name: string, rehearsal = false): Job => {
    const out = join(dir, name);
    return { name, issue: 758, worktree: join(dir, 'worktree'), commit, out,
      go: { quote: 'Go', date: '2026-11-29' },
      command: ['node', 'load/move/run.ts', '--out', out, '--diagnostic', '--commit', commit, '--read-lanes', 'all',
        ...(rehearsal ? ['--rehearsal'] : [])] };
  };
  const selected = makeJob('short', true);
  const formal = { ...makeJob('formal'), rehearsal: { chainDir: dir, job: selected.name } };
  const queue: Queue = { name: 'rehearsals', chainDir: dir, hostBusy: join(dir, 'HOST-BUSY'), jobs: [selected] };
  const result = { outcome: 'done', jobs: [{ name: selected.name, exit: 0 }] };
  const write = (file: string, value: unknown) => writeFileSync(file, JSON.stringify(value));
  const writeQueue = () => write(join(dir, 'queue.json'), queue);
  const writeResult = () => write(join(dir, 'launcher.out'), result);
  const writeStatus = (value: unknown, job = selected) => {
    mkdirSync(job.out, { recursive: true });
    write(join(job.out, 'status.json'), value);
  };
  writeQueue();
  writeResult();
  writeStatus(status);
  const verify = () => rehearsalProblem(formal, read);
  return { dir, selected, formal, queue, result, makeJob, writeQueue, writeResult, writeStatus, verify };
}

test('the latest complete rehearsal qualifies with a fresh --out and --rehearsal in any position', t => {
  const f = fixture(t);
  const earlier = f.makeJob('earlier-attempt', true);
  const different = f.makeJob('channels-only', true);
  const recorded = f.makeJob('recorded');
  different.command[different.command.indexOf('all')] = 'channels';
  f.selected.command = ['node', 'load/move/run.ts', '--read-lanes', 'all', '--rehearsal', '--commit', commit,
    '--diagnostic', '--out', f.selected.out];
  f.queue.jobs.push(earlier, different, recorded);
  f.writeQueue();
  f.writeStatus({ ...status, outcome: 'result-failure', finished: '2026-11-29T00:50:00.000Z' }, earlier);
  assert.equal(f.verify(), null);
});

test('the gate matches equals and space forms, normalized command paths and a trailing --', t => {
  const f = fixture(t);
  f.selected.worktree = join(f.dir, 'rehearsal-worktree');
  f.selected.command = ['/usr/local/bin/node', './load/move/run.ts', `--out=${relative(f.selected.worktree, f.selected.out)}`,
    '--diagnostic', `--commit=${commit}`, '--read-lanes=all', '--rehearsal', '--'];
  f.formal.command[1] = join(f.formal.worktree, 'load/move/run.ts');
  f.writeQueue();
  assert.equal(f.verify(), null);
});

for (const explicit of ['selected', 'formal'] as const) {
  test(`the gate matches diagnostic defaults when ${explicit} spells them out`, t => {
    const f = fixture(t);
    f.formal.command = ['node', 'load/move/run.ts', '--diagnostic', '--out', f.formal.out];
    f.selected.command = ['node', 'load/move/run.ts', '--diagnostic', '--out', f.selected.out, '--rehearsal'];
    f[explicit].command.push(`--commit=${diagnosticCommit}`, '--sizes=100', '--round=1', '--read-lanes=all', '--send-rate=250');
    f.writeQueue();
    assert.equal(f.verify(), null);
  });
}

test('the gate requires the same calibrated diagnostic send rate in both jobs', t => {
  const f = fixture(t);
  f.selected.command.push('--send-rate=160');
  f.writeQueue();
  assert.match(f.verify() ?? '', /command must match/);
  f.formal.command.push('--send-rate=120');
  assert.match(f.verify() ?? '', /command must match/);
  f.formal.command.pop();
  f.formal.command.push('--send-rate', '160');
  assert.equal(f.verify(), null);
});

test('an ungated job never reads rehearsal artifacts', t => {
  const ungated = fixture(t).makeJob('ungated');
  assert.equal(rehearsalProblem(ungated, () => assert.fail('unexpected read')), null);
});

test('queue validation reports both rehearsal fields alongside other problems', t => {
  const f = fixture(t);
  const parse = (job: object) => parseQueue(JSON.stringify({ ...f.queue, jobs: [job] }));
  const valid = { chainDir: f.dir, job: 'd0.short-1_retry' };
  assert.deepEqual(parse({ ...f.formal, rehearsal: valid }).jobs[0].rehearsal, valid);
  assert.throws(() => parse({ ...f.formal, rehearsal: { chainDir: 'relative', job: 'bad/name' }, go: null }),
    (e: Error) => /no quoted go/.test(e.message) && /rehearsal.chainDir must be an absolute path/.test(e.message) &&
      /rehearsal.job must be/.test(e.message));
  for (const rehearsal of [null, 'path', []]) {
    assert.throws(() => parse({ ...f.formal, rehearsal }), /rehearsal must be an object/);
  }
});

function launcher(t: TestContext) {
  const f = fixture(t);
  const chainDir = join(f.dir, 'formal-chain');
  mkdirSync(chainDir);
  const queue: Queue = { ...f.queue, chainDir, jobs: [f.formal] };
  const spawned: string[][] = [];
  let clock = 0;
  const deps: Deps = {
    platform: { name: 'fake', inhibit: argv => argv, violations: () => [], thermal: () => null,
      loadAverages: () => ({ load1: 0, load5: 0, load15: 0 }), record: () => ({}) as ReturnType<Deps['platform']['record']> },
    exec: argv => ({ status: 0, stdout: argv[0] === 'git' && argv[1] === 'rev-parse' ? commit
      : argv[0] === 'cat' ? '26.13.1' : '' }),
    spawn: argv => { spawned.push(argv); return { done: Promise.resolve(0), kill() {}, alive: () => false }; },
    captureLogs: () => assert.fail('unexpected log capture'),
    exists: existsSync, read, claim: (path, text) => { writeFileSync(path, text, { flag: 'wx' }); return true; },
    remove: path => rmSync(path), append: appendFileSync, write: writeFileSync,
    freeBytes: () => 100 * 1024 ** 3, dockerFreeBytes: () => assert.fail('unexpected Docker space check'),
    nodeVersion: 'v26.13.1', pid: 42, sessionId: () => 'formal-session', now: () => new Date(clock), mono: () => clock,
    sleep: async () => assert.fail('unexpected idle wait'), pause: async ms => { clock += ms; },
    every: () => assert.fail('unexpected thermal sampling'), onSignal() {},
  };
  return { ...f, queue, deps, spawned, start: () => launch(queue, deps) };
}

test('a refused first rehearsal stops before any host work', async t => {
  const f = launcher(t);
  rmSync(join(f.dir, 'launcher.out'));
  f.deps.exec = () => assert.fail('unexpected host command');
  f.deps.exists = () => assert.fail('unexpected host check');
  f.deps.claim = () => assert.fail('unexpected HOST-BUSY claim');
  assert.deepEqual(await f.start(), {
    outcome: 'stop', reason: 'formal rehearsal gate: rehearsal launcher.out is missing or unreadable', jobs: [],
  });
  assert.deepEqual(f.spawned, []);
  assert.equal(JSON.parse(readFileSync(join(f.queue.chainDir, 'session.json'), 'utf8')).hostBusy, 'never claimed');
});

test('the launcher starts a qualifying formal job once', async t => {
  const f = launcher(t);
  assert.deepEqual(await f.start(), { outcome: 'done', jobs: [{ name: f.formal.name, exit: 0 }] });
  assert.deepEqual(f.spawned, [f.formal.command]);
  assert.equal(existsSync(f.queue.hostBusy), false);
});

test('a refused later rehearsal stops before its idle check', async t => {
  const f = launcher(t);
  const first = f.makeJob('first');
  f.queue.jobs.unshift(first);
  rmSync(join(f.dir, 'launcher.out'));
  const result = await f.start();
  assert.equal(result.outcome, 'stop');
  assert.deepEqual(result.jobs, [{ name: first.name, exit: 0 }]);
  assert.match(result.reason ?? '', /formal rehearsal gate/);
  assert.doesNotMatch(readFileSync(join(f.queue.chainDir, 'chain.log'), 'utf8'), /formal: waiting for an idle host/);
  assert.deepEqual(f.spawned, [first.command]);
  assert.equal(existsSync(f.queue.hostBusy), false);
});

test('a rehearsal that becomes stale during the command gate blocks the formal spawn', async t => {
  const f = launcher(t);
  f.queue.jobs[0].gate = ['check'];
  const retry = f.makeJob('retry', true);
  const priorSpawn = f.deps.spawn;
  f.deps.spawn = (argv, opts) => {
    f.writeStatus({ ...status, outcome: 'result-failure', finished: '2026-11-29T01:01:00.000Z' }, retry);
    // Add the retry to the rehearsal chain referenced by the formal job.
    const chainFile = join(f.dir, 'queue.json');
    const chain = parseQueue(readFileSync(chainFile, 'utf8'));
    chain.jobs.push(retry);
    writeFileSync(chainFile, JSON.stringify(chain));
    return priorSpawn(argv, opts);
  };
  const result = await f.start();
  assert.equal(result.outcome, 'stop');
  assert.match(result.reason ?? '', /retry finished later than short/);
  assert.deepEqual(f.spawned, [['check']]);
});

for (const [file, message] of [
  ['launcher.out', /launcher.out is missing or unreadable/],
  ['queue.json', /queue.json is missing or unreadable/],
  ['short/status.json', /status.json is missing or unreadable/],
] as const) {
  test(`the gate refuses missing ${file}`, t => {
    const f = fixture(t);
    rmSync(join(f.dir, file));
    assert.match(f.verify() ?? '', message);
  });
  test(`the gate refuses malformed ${file}`, t => {
    const f = fixture(t);
    writeFileSync(join(f.dir, file), '{');
    assert.match(f.verify() ?? '', /invalid/);
  });
}

test('the gate requires a completed rehearsal chain and a unique exit 0 for the selected job', t => {
  const f = fixture(t);
  f.result.outcome = 'stop';
  f.writeResult();
  assert.match(f.verify() ?? '', /outcome done/);
  f.result.outcome = 'done';
  f.result.jobs[0].exit = 1;
  f.writeResult();
  assert.match(f.verify() ?? '', /no unique exit 0/);
  f.result.jobs = [{ name: 'other', exit: 0 }];
  f.writeResult();
  assert.match(f.verify() ?? '', /no unique exit 0/);
  f.result.jobs = [{ name: f.selected.name, exit: 0 }, { name: f.selected.name, exit: 0 }];
  f.writeResult();
  assert.match(f.verify() ?? '', /no unique exit 0/);
});

test('the gate requires the selected queue entry and the same worktree commit', t => {
  const f = fixture(t);
  f.queue.jobs = [f.makeJob('other', true)];
  f.writeQueue();
  assert.match(f.verify() ?? '', /short is missing from queue.json/);
  f.queue.jobs = [{ ...f.selected, commit: 'fedcba0' }];
  f.writeQueue();
  assert.match(f.verify() ?? '', /different worktree commit/);
});

test('the gate requires matching options with the rehearsal flag and binds status.json to --out', t => {
  const f = fixture(t);
  const command = [...f.selected.command];
  f.selected.command.pop();
  f.writeQueue();
  assert.match(f.verify() ?? '', /command must match/);
  f.selected.command = command.map(arg => arg === 'all' ? 'channels' : arg);
  f.writeQueue();
  assert.match(f.verify() ?? '', /command must match/);
  f.selected.command = command.map(arg => arg === f.selected.out ? f.formal.out : arg);
  f.writeQueue();
  assert.match(f.verify() ?? '', /--out does not match its queue output/);
  f.formal.command.push('--rehearsal');
  assert.match(f.verify() ?? '', /expected a recorded Move command/);
});

test('the gate refuses when the formal --out differs from the queue output', t => {
  const f = fixture(t);
  f.formal.command[f.formal.command.indexOf(f.formal.out)] = f.selected.out;
  assert.match(f.verify() ?? '', /formal command: --out does not match its queue output/);
});

test('the gate distinguishes diagnostic app commits, sizes and rounds', t => {
  const f = fixture(t);
  const command = f.formal.command.map(arg => arg === commit ? diagnosticCommit : arg);
  for (const different of [command, [...f.formal.command, '--sizes=1000'], [...f.formal.command, '--round=2']]) {
    f.formal.command = different;
    assert.match(f.verify() ?? '', /command must match/, different.join(' '));
  }
});

for (const [name, extra, message] of [
  ['unknown flag', ['--unknown=1'], /Unknown option '--unknown'/],
  ['duplicate --out', ['--out=ignored'], /expected exactly one --out/],
  ['duplicate --rehearsal', ['--rehearsal'], /duplicate --rehearsal/],
] as const) {
  test(`the gate refuses a selected rehearsal with ${name}`, t => {
    const f = fixture(t);
    f.selected.command.push(...extra);
    f.writeQueue();
    assert.match(f.verify() ?? '', message);
  });

  test(`the latest scan refuses a newer rehearsal with ${name}`, t => {
    const f = fixture(t);
    const retry = f.makeJob('retry', true);
    retry.command.push(...extra);
    f.queue.jobs.push(retry);
    f.writeQueue();
    f.writeStatus({ ...status, outcome: 'result-failure', finished: '2026-11-29T01:01:00.000Z' }, retry);
    const problem = f.verify() ?? '';
    assert.match(problem, /rehearsal chain job retry command/);
    assert.match(problem, message);
  });
}

test('the gate refuses an unknown formal flag', t => {
  const f = fixture(t);
  f.formal.command.push('--unknown');
  assert.match(f.verify() ?? '', /formal command: Unknown option '--unknown'/);
});

for (const [field, value] of Object.entries({ mode: 'recorded', outcome: 'result-failure', summaryFailed: true, sampling: false })) {
  test(`the gate refuses a rehearsal with invalid ${field}`, t => {
    const f = fixture(t);
    f.writeStatus({ ...status, [field]: value });
    assert.match(f.verify() ?? '', new RegExp(`status.json must have ${field}=`));
  });
}

test('the gate requires all formal stages, including the selected round and sizes', t => {
  const f = fixture(t);
  for (const job of [f.selected, f.formal]) job.command.push('--sizes', '100,1000', '--round', '2');
  f.writeQueue();
  f.writeStatus({ ...status, complete: ['D-100-r2-move', 'D-100-r2-baseline'] });
  assert.match(f.verify() ?? '', /missing completed stages D-1000-r2-move, D-1000-r2-baseline/);
});

test('the gate refuses absent, malformed and failing checks', t => {
  const f = fixture(t);
  f.writeStatus({ ...status, checks: undefined });
  assert.match(f.verify() ?? '', /no recorded checks/);
  f.writeStatus({ ...status, checks: [] });
  assert.match(f.verify() ?? '', /no recorded checks/);
  f.writeStatus({ ...status, checks: [{ name: 'Collector integrity', passed: 'true', detail: '' }] });
  assert.match(f.verify() ?? '', /invalid check/);
  f.writeStatus({ ...status, checks: [...status.checks, { name: 'Collector integrity', passed: false, detail: 'lost samples' }] });
  assert.match(f.verify() ?? '', /rehearsal check failed: Collector integrity \(lost samples\)/);
});

test('a newer failed rehearsal with equivalent options blocks an older pass regardless of queue order', t => {
  const f = fixture(t);
  f.formal.command = ['node', 'load/move/run.ts', '--out', f.formal.out, '--diagnostic'];
  f.selected.command = ['node', 'load/move/run.ts', '--out', f.selected.out, '--diagnostic', '--rehearsal'];
  const retry = f.makeJob('retry', true);
  retry.command = ['/usr/local/bin/node', './load/move/run.ts', '--round=1', '--read-lanes=all', '--rehearsal',
    `--commit=${diagnosticCommit}`, '--diagnostic', '--sizes=100', '--send-rate=250', `--out=${relative(retry.worktree, retry.out)}`, '--'];
  f.queue.jobs.unshift(retry);
  f.writeQueue();
  f.writeStatus({ ...status, outcome: 'result-failure', finished: '2026-11-29T10:01:00+09:00' }, retry);
  assert.match(f.verify() ?? '', /retry finished later than short/);
});

test('the gate refuses another matching rehearsal with an equal finish time', t => {
  const f = fixture(t);
  const retry = f.makeJob('retry', true);
  f.queue.jobs.push(retry);
  f.writeQueue();
  f.writeStatus({ ...status, outcome: 'result-failure' }, retry);
  assert.match(f.verify() ?? '', /retry finished at the same time as short/);
});

test('the gate refuses when the selected or another matching rehearsal cannot be dated', t => {
  const f = fixture(t);
  f.writeStatus({ ...status, finished: undefined });
  assert.match(f.verify() ?? '', /short status.json has no valid finished time/);
  f.writeStatus(status);
  const retry = f.makeJob('retry', true);
  f.queue.jobs.push(retry);
  f.writeQueue();
  assert.match(f.verify() ?? '', /retry status.json is missing or unreadable/);
  f.writeStatus({ ...status, finished: 'unparseable' }, retry);
  assert.match(f.verify() ?? '', /retry status.json has no valid finished time/);
  writeFileSync(join(retry.out, 'status.json'), '{');
  assert.match(f.verify() ?? '', /retry status.json is invalid JSON/);
});
