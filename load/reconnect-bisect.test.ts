import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { text } from 'node:stream/consumers';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { formatHostBusy } from './launcher/host-busy.ts';
import { git, oldProbe, prepareOldProbe } from './reconnect-212/backport.ts';
import { claimBisectLaunch } from './reconnect-212/bisect-launch.ts';
import { comparison, medianOfThree, throughputRate } from './reconnect-212/throughput.ts';

const row = {
  record: 'reconnect_probe', phase: 'throughput', invalid: false, completed: true,
  workers: 2, rounds: 2, successes: 4, subscription_errors: 0, handshake_errors: 0,
  abnormal_disconnects: 0, intended_refusals: { total: 0 }, successes_per_s: 80,
};

test('reconnect comparison marks an adjacent drop strictly greater than 5 percent', () => {
  assert.equal(medianOfThree([98, 112, 100]), 100);
  assert.throws(() => medianOfThree([100, 101]));
  assert.deepEqual(comparison(null, 100), { drop_fraction: null, step_over_5_percent: false });
  assert.equal(comparison(100, 95).step_over_5_percent, false);
  assert.equal(comparison(100, 94.99).step_over_5_percent, true);
  assert.equal(comparison(94.99, 100).step_over_5_percent, false);
});

test('reconnect comparison rejects invalid or incomplete runs', () => {
  assert.equal(throughputRate(JSON.stringify(row), 2, 2), 80);
  for (const update of [{ invalid: true }, { completed: false }, { successes: 3 },
    { subscription_errors: 1 }, { abnormal_disconnects: 1 }, { handshake_errors: 1 }]) {
    assert.throws(() => throughputRate(JSON.stringify({ ...row, ...update }), 2, 2));
  }
  assert.throws(() => throughputRate(`${JSON.stringify(row)}\n${JSON.stringify(row)}`, 2, 2));
});

for (const field of ['delivery_loss', 'authorization_violations'] as const) {
  test(`reconnect comparison rejects nonzero ${field}`, () => {
    assert.equal(throughputRate(JSON.stringify({ ...row, [field]: 0 }), 2, 2), 80);
    assert.throws(() => throughputRate(JSON.stringify({ ...row, [field]: 1 }), 2, 2),
      /incomplete or failed throughput sample/);
  });
}

function isolatedCheckout(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'reconnect-bisect-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repo = join(directory, 'repo');
  const hooks = join(directory, 'hooks');
  git(directory, 'init', '--template=', repo);
  mkdirSync(hooks);
  git(repo, 'config', 'core.hooksPath', hooks);
  mkdirSync(join(repo, 'server/src/realtime'), { recursive: true });
  mkdirSync(join(repo, 'server/src/messages'));
  writeFileSync(join(repo, 'server/Cargo.toml'), '[dependencies]\nrand = "=0.9.5"\n');
  writeFileSync(join(repo, 'server/src/realtime/tests.rs'), '');
  writeFileSync(join(repo, 'server/src/messages/admission.rs'), 'const CHANNEL_WATERMARK_CAP: usize = 2;\n');
  git(repo, 'add', 'server');
  const tree = git(repo, 'write-tree');
  const revision = (...parents: string[]) => git(repo, '-c', 'user.name=Probe Test', '-c', 'user.email=probe@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit-tree', tree, '-m', 'Synthetic probe fixture', ...parents);
  const from = revision();
  const to = revision('-p', from);
  git(repo, 'update-ref', 'HEAD', to);
  // Resolve the backport's default revision within the fixture repository.
  git(repo, 'update-ref', `refs/tags/${oldProbe}`, from);
  return { directory, repo, hooks, from, to };
}

function launcherFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'reconnect-bisect-launch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const marker = join(directory, 'HOST-BUSY');
  const claim = formatHostBusy('queue-212', ['reconnect-bisect'], new Date(0), 'session-212');
  writeFileSync(marker, claim);
  const env = { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: 'reconnect-bisect', FUKULOW_LAUNCH_SESSION: 'session-212' };
  return { marker, claim, env, driverLock: `${marker}.reconnect-bisect` };
}

test('reconnect bisect requires all three launcher values', t => {
  const { env, driverLock } = launcherFixture(t);
  for (const name of Object.keys(env)) {
    assert.throws(() => claimBisectLaunch({ ...env, [name]: undefined }), /requires an approved launcher job/);
  }
  assert.equal(existsSync(driverLock), false);
});

test('reconnect bisect refuses a missing launcher marker', t => {
  const { marker, env, driverLock } = launcherFixture(t);
  rmSync(marker);
  assert.throws(() => claimBisectLaunch(env), /HOST-BUSY marker is missing/);
  assert.equal(existsSync(marker), false);
  assert.equal(existsSync(driverLock), false);
});

test('reconnect bisect refuses a launcher marker with another session or job', t => {
  const { marker, claim, env, driverLock } = launcherFixture(t);
  assert.throws(() => claimBisectLaunch({ ...env, FUKULOW_LAUNCH_SESSION: 'different-session' }), /does not match/);
  assert.throws(() => claimBisectLaunch({ ...env, FUKULOW_LAUNCH_JOB: 'different-job' }), /does not match/);
  assert.equal(readFileSync(marker, 'utf8'), claim);
  assert.equal(existsSync(driverLock), false);
});

function probeFixture(t: TestContext) {
  const active: { child: ReturnType<typeof spawn>; ready: string }[] = [];
  t.after(() => {
    for (const { child, ready } of active) {
      // Also clean up if a regression puts fake Cargo in its own group.
      const groups = [child.pid, existsSync(ready) ? Number(readFileSync(ready, 'utf8')) : undefined];
      for (const pgid of groups) {
        if (!pgid) continue;
        try {
          process.kill(-pgid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
    }
  });
  const checkout = isolatedCheckout(t);
  const launch = launcherFixture(t);
  const { directory, repo, from, to } = checkout;
  const bin = join(directory, 'bin');
  const scratch = join(directory, 'scratch');
  mkdirSync(bin);
  mkdirSync(scratch);
  const psFailure = join(directory, 'ps-failure');
  writeFileSync(join(bin, 'ps'), `#!/usr/bin/env bash
set -euo pipefail
if [[ -f "$PROBE_PS_FAILURE" ]]; then exit 1; fi
exec /bin/ps "$@"
`, { mode: 0o755 });
  writeFileSync(join(bin, 'cargo'), `#!/usr/bin/env node
const { execFileSync, spawn } = require('node:child_process');
const { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { PROBE_READY: ready, PROBE_CALLS: calls, PROBE_FROM: from, PROBE_MODE: mode,
  FUKULOW_HOST_BUSY: marker, SAMPLE_STARTS: sampleStarts } = process.env;
if (mode === 'build-failure') process.exit(101);
const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
appendFileSync(calls, head + '\\n');
const count = readFileSync(calls, 'utf8').trim().split('\\n').length;
if (mode === 'hold' || mode === 'hold-tree') {
  if (mode === 'hold-tree') {
    const leaf = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(99), 30_000)'], { stdio: 'ignore' });
    writeFileSync(ready + '.leaf', String(leaf.pid));
  }
  writeFileSync(ready + '.tmp', String(process.pid));
  renameSync(ready + '.tmp', ready);
  setTimeout(() => process.exit(99), 30_000);
} else {
  if (sampleStarts) {
    appendFileSync(sampleStarts, head + '\\n');
    console.log('running 1 test');
  }
  const invalid = mode === 'invalid' && count === 2;
  const summary = { ...${JSON.stringify(row)}, invalid, successes_per_s: head === from ? 100 : mode === 'flat' ? 95 : 90,
    outcome_classes: { unexplained_abnormal: { total: Number(invalid) } } };
  if (count === 3) {
    if (mode === 'replace') {
      writeFileSync(marker + '.next', readFileSync(marker));
      renameSync(marker + '.next', marker);
    } else if (mode === 'remove') {
      rmSync(marker);
    } else if (mode === 'unreadable') {
      rmSync(marker);
      mkdirSync(marker);
    }
  }
  console.log(JSON.stringify(summary));
  if (invalid) process.exitCode = 101;
  if (mode === 'late-exit' && count === 2) process.exitCode = 102;
}
`, { mode: 0o755 });
  const driver = new URL('./reconnect-212/bisect-run.ts', import.meta.url).href;
  const probeSource = fileURLToPath(new URL('../server/src/realtime/tests', import.meta.url));
  const script = `import { runBisect } from ${JSON.stringify(driver)};
const [root, from, to, out] = process.argv.slice(1);
const interval = process.env.SAMPLE_STARTS && { sampleStarts: process.env.SAMPLE_STARTS, probeSource: ${JSON.stringify(probeSource)} };
process.exitCode = await runBisect(root, [from, to], out, interval || undefined);`;
  return { ...checkout, ...launch, scratch, psFailure, start(mode: string, name = 'out', interval = false) {
    const out = join(directory, name);
    const ready = join(directory, `${name}.pid`);
    const calls = join(directory, `${name}.calls`);
    const child = spawn(process.execPath, ['--input-type=module', '--eval', script, repo, from, to, out], {
      cwd: repo, detached: true, stdio: ['ignore', 'ignore', 'pipe'],
      env: { ...process.env, ...launch.env, TMPDIR: scratch, DATABASE_URL: 'unused-by-fake-cargo', PROBE_READY: ready,
        PROBE_CALLS: calls, PROBE_FROM: from, PROBE_MODE: mode, WORKERS: '2', ATTEMPTS: '2',
        SAMPLE_STARTS: interval ? join(directory, `${name}.starts.jsonl`) : undefined,
        PROBE_PS_FAILURE: psFailure,
        PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter) },
    });
    active.push({ child, ready });
    let stderr = '';
    child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
    return { child, ready, calls, out, stderr: () => stderr, exited: once(child, 'close') };
  } };
}

async function waitFor(ready: () => boolean) {
  const deadline = AbortSignal.timeout(5_000);
  while (!ready()) await delay(10, undefined, { signal: deadline });
}

function stepRows(out: string) {
  return readFileSync(join(out, 'steps.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

for (const { mode, outcome, exit, logs } of [
  { mode: 'flat', outcome: 'interval_not_reproduced', exit: 0, logs: 6 },
  { mode: 'valid', outcome: 'explained_target_reached', exit: 0, logs: 12 },
  { mode: 'invalid', outcome: 'invalid_sample', exit: 0, logs: 2 },
  { mode: 'build-failure', outcome: 'harness_error', exit: 1, logs: 1 },
]) {
  test(`reconnect interval driver writes ${outcome} with exit ${exit}`, { timeout: 15_000 }, async t => {
    const { start, driverLock } = probeFixture(t);
    const { exited, out, stderr } = start(mode, 'interval', true);
    assert.deepEqual(await exited, [exit, null], stderr());
    const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
    assert.equal(result.outcome, outcome);
    const rawLogs = readdirSync(out).filter(file => file.endsWith('.log'));
    assert.equal(rawLogs.length, logs);
    assert.ok(rawLogs.every(file => file.startsWith('visit-')));
    assert.equal(existsSync(driverLock), false);
    const last = stepRows(out).at(-1);
    assert.equal(last.valid, mode === 'flat' || mode === 'valid');
    if (mode === 'invalid') assert.deepEqual(last.samples, [100]);
  });
}

test('reconnect bisect dry run prints the fixed criterion without the launcher', t => {
  const { repo, from, to } = isolatedCheckout(t);
  const cli = fileURLToPath(new URL('./reconnect-bisect.ts', import.meta.url));
  const { stdout, stderr, status } = spawnSync(process.execPath, [cli, '--from', from, '--to', to], {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH },
  });
  assert.equal(status, 0, stderr);
  const dry = JSON.parse(stdout);
  assert.equal(dry.mode, 'throughput-binary-search');
  assert.equal(dry.runs_per_commit, 3);
  assert.equal(dry.bad_when, 'median < good_median * 0.95');
  assert.equal(dry.multi_step_below_fraction_of_endpoint_drop, 0.6);
  assert.equal(existsSync(join(repo, dry.out)), false);
});

for (const { mode, message } of [
  { mode: 'replace', message: 'marker was replaced' },
  { mode: 'remove', message: 'marker is missing' },
  { mode: 'unreadable', message: 'marker is unreadable' },
]) {
  test(`reconnect bisect stops before the next commit when the launcher HOST-BUSY ${message}`,
    { timeout: 15_000 }, async t => {
      const { start, from, to, marker, claim, driverLock } = probeFixture(t);
      const { exited, out, calls, stderr } = start(mode);
      assert.deepEqual(await exited, [1, null], stderr());
      assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [from, from, from]);
      const steps = stepRows(out).map(step => step.role);
      // The claim check can run while the last probe is still finishing or before the next commit.
      assert.deepEqual(steps, steps.length ? ['endpoint_good'] : []);
      const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
      assert.equal(result.outcome, 'stopped');
      assert.equal(result.stop.commit, steps.length ? to : from);
      assert.equal(result.stop.role, steps.length ? 'endpoint_bad' : 'endpoint_good');
      assert.ok(result.stop.reason.includes(message), result.stop.reason);
      if (mode === 'replace') assert.equal(readFileSync(marker, 'utf8'), claim);
      if (mode === 'remove') assert.equal(existsSync(marker), false);
      if (mode === 'unreadable') assert.deepEqual(readdirSync(marker), []);
      assert.equal(existsSync(driverLock), false);
    });
}

test('reconnect bisect allows exactly one concurrent driver under the same launch', { timeout: 15_000 }, async t => {
  const { start, marker, claim, driverLock } = probeFixture(t);
  const drivers = [start('hold', 'first'), start('hold', 'second')];
  const losers = () => drivers.filter(driver => driver.child.exitCode !== null);
  const probing = () => drivers.filter(driver => existsSync(driver.ready));
  await waitFor(() => losers().length + probing().length >= 2);
  assert.equal(probing().length, 1, 'exactly one driver reached fake Cargo');
  assert.equal(losers().length, 1);
  const [winner] = probing();
  const [loser] = losers();
  assert.deepEqual(await loser.exited, [1, null]);
  assert.match(loser.stderr(), /already holds the driver lock/);
  assert.equal(existsSync(loser.out), false);
  assert.equal(existsSync(driverLock), true);
  assert.ok(winner.child.kill('SIGTERM'));
  assert.deepEqual(await winner.exited, [128 + constants.signals.SIGTERM, null]);
  assert.equal(existsSync(driverLock), false);
  assert.equal(readFileSync(marker, 'utf8'), claim);
});

test('reconnect bisect records rejected probe outcome classes without retrying', { timeout: 15_000 }, async t => {
  const { start, from, marker, claim, driverLock } = probeFixture(t);
  const { exited, out, calls, stderr } = start('invalid');
  assert.deepEqual(await exited, [1, null], stderr());
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [from, from]);
  const [step, ...extra] = stepRows(out);
  assert.deepEqual(extra, []);
  assert.equal(step.commit, from);
  assert.deepEqual(step.samples, [100]);
  assert.equal(step.invalid_sample.index, 2);
  assert.deepEqual(step.invalid_sample.outcome_classes, [{ unexplained_abnormal: { total: 1 } }]);
  assert.match(step.invalid_sample.reason, /incomplete or failed throughput sample \(cargo exited with 101\)/);
  assert.equal(readFileSync(marker, 'utf8'), claim);
  assert.equal(existsSync(driverLock), false);
});

test('reconnect bisect records a non-zero Cargo exit after a valid summary as the rejected sample', { timeout: 15_000 }, async t => {
  const { start, from, marker, claim, driverLock } = probeFixture(t);
  const { exited, out, calls, stderr } = start('late-exit');
  assert.deepEqual(await exited, [1, null], stderr());
  assert.deepEqual(readFileSync(calls, 'utf8').trim().split('\n'), [from, from]);
  const [step, ...extra] = stepRows(out);
  assert.deepEqual(extra, []);
  assert.deepEqual(step.samples, [100]);
  assert.equal(step.invalid_sample.index, 2);
  assert.deepEqual(step.invalid_sample.outcome_classes, [{ unexplained_abnormal: { total: 0 } }]);
  assert.equal(step.invalid_sample.reason, 'cargo exited with 102');
  assert.equal(readFileSync(marker, 'utf8'), claim);
  assert.equal(existsSync(driverLock), false);
});

test('reconnect bisect records adjacent endpoint repeats in separate logs', { timeout: 15_000 }, async t => {
  const { start, from, to, marker, claim, driverLock } = probeFixture(t);
  const { exited, out, stderr } = start('valid');
  assert.deepEqual(await exited, [0, null], stderr());
  const steps = stepRows(out);
  assert.deepEqual(steps.map(step => [step.role, step.commit, step.median_successes_per_s]), [
    ['endpoint_good', from, 100], ['endpoint_bad', to, 90], ['confirm_parent', from, 100], ['confirm_child', to, 90],
  ]);
  assert.equal(readdirSync(out).filter(file => file.endsWith('.log')).length, 12);
  assert.equal(JSON.parse(readFileSync(join(out, 'result.json'), 'utf8')).outcome, 'confirmed');
  assert.equal(readFileSync(marker, 'utf8'), claim);
  assert.equal(existsSync(driverLock), false);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`reconnect bisect cleans up an active probe on ${signal}`, { timeout: 15_000 }, async t => {
    const { repo, scratch, marker, claim, driverLock, start } = probeFixture(t);
    const originalWorktrees = git(repo, 'worktree', 'list', '--porcelain');
    const { child, out, ready, exited, stderr } = start('hold-tree');
    await waitFor(() => existsSync(ready) || child.exitCode !== null);
    assert.ok(existsSync(ready), stderr());
    assert.equal(readFileSync(marker, 'utf8'), claim);
    assert.ok(existsSync(driverLock), 'the driver held the separate instance lock');
    assert.notEqual(git(repo, 'worktree', 'list', '--porcelain'), originalWorktrees);
    assert.ok(child.kill(signal));
    assert.deepEqual({ exit: await exited, lock: existsSync(driverLock), scratch: readdirSync(scratch),
      worktrees: git(repo, 'worktree', 'list', '--porcelain') }, {
      exit: [128 + constants.signals[signal], null], lock: false, scratch: [], worktrees: originalWorktrees,
    });
    assert.equal(readFileSync(marker, 'utf8'), claim);
    assert.throws(() => process.kill(Number(readFileSync(ready, 'utf8')), 0), { code: 'ESRCH' });
    assert.throws(() => process.kill(Number(readFileSync(ready + '.leaf', 'utf8')), 0), { code: 'ESRCH' });
    const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
    assert.equal(result.stop.reason, `received ${signal}`);
  });
}

test('reconnect probe stays visible to the launcher after the driver is SIGKILLed', { timeout: 15_000 }, async t => {
  const { driverLock, start } = probeFixture(t);
  const { child, ready, exited, stderr } = start('hold-tree');
  await waitFor(() => existsSync(ready) || child.exitCode !== null);
  assert.ok(existsSync(ready), stderr());
  assert.ok(child.pid);
  assert.ok(child.kill('SIGKILL'));
  assert.deepEqual(await exited, [null, 'SIGKILL']);

  const leaf = readFileSync(ready + '.leaf', 'utf8');
  const group = execFileSync('/bin/ps', ['-o', 'pgid=', '-p', leaf], { encoding: 'utf8' }).trim();
  assert.equal(Number(group), child.pid);
  assert.equal(process.kill(-child.pid, 0), true);
  assert.equal(existsSync(driverLock), true);
});

for (const leaveOrphan of [false, true]) {
  test(leaveOrphan ? 'reconnect probe kills a new caffeinate orphan and reports lingering on macOS'
    : 'reconnect probe succeeds under caffeinate and leaves the launcher assertion alive',
  { skip: process.platform !== 'darwin', timeout: 15_000 }, async t => {
    const cargo = leaveOrphan ? [process.execPath, '--input-type=module', '--eval', `
import { spawn } from 'node:child_process';
import { once } from 'node:events';
const orphan = spawn('/usr/bin/caffeinate', ['-t', '30'], { stdio: 'ignore' });
await once(orphan, 'spawn');
orphan.unref();
console.log(orphan.pid);
`] : ['/usr/bin/true'];
    const module = new URL('./reconnect-212/bisect-process.ts', import.meta.url).href;
    const driver = String.raw`
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { probeProcesses } from ${JSON.stringify(module)};
const rows = execFileSync('/bin/ps', ['-ww', '-A', '-o', 'pid=,ppid=,pgid=,comm='], { encoding: 'utf8' });
const helper = rows.split('\n').map(line => line.trim().split(/\s+/, 4)).find(([, parent, group, command]) =>
  Number(parent) === process.pid && Number(group) === process.pid && command?.split('/').at(-1) === 'caffeinate');
assert.ok(helper, 'caffeinate forked a power assertion helper in the driver group');
const probe = probeProcesses();
const result = await probe.run(${JSON.stringify(cargo)}, {
  cwd: process.cwd(), env: process.env, fd: 1, signal: new AbortController().signal,
});
assert.equal(probe.stopped, true);
const state = execFileSync('/bin/ps', ['-o', 'state=', '-p', helper[0]], { encoding: 'utf8' }).trim();
assert.match(state, /^[^Z]/, 'the launcher helper is still alive');
console.log(JSON.stringify(result));
`;
    const child = spawn('/usr/bin/caffeinate', ['-dimsu', process.execPath, '--input-type=module', '--eval', driver], {
      detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const pid = child.pid;
    assert.ok(pid);
    t.after(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    });
    const [exit, stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
    assert.deepEqual(exit, [0, null], stderr);
    const lines = stdout.trim().split('\n');
    if (leaveOrphan) {
      const orphan = Number(lines.shift());
      assert.ok(Number.isSafeInteger(orphan) && orphan > 1);
      assert.throws(() => process.kill(orphan, 0), { code: 'ESRCH' });
    }
    assert.deepEqual(lines, [JSON.stringify(leaveOrphan ? 'probe processes outlived Cargo' : null)]);
  });
}

test('reconnect bisect leaves its lock and checkout when probe stop cannot be confirmed', { timeout: 15_000 }, async t => {
  const { marker, claim, driverLock, scratch, psFailure, start } = probeFixture(t);
  const { child, ready, exited, out, stderr } = start('hold-tree');
  await waitFor(() => existsSync(ready) || child.exitCode !== null);
  assert.ok(existsSync(ready), stderr());
  writeFileSync(psFailure, '');
  assert.ok(child.kill('SIGTERM'));
  assert.deepEqual(await exited, [128 + constants.signals.SIGTERM, null], stderr());
  assert.ok(child.pid);
  assert.equal(process.kill(-child.pid, 0), true);
  assert.equal(readFileSync(marker, 'utf8'), claim);
  assert.equal(existsSync(driverLock), true);
  assert.equal(existsSync(join(scratch, readdirSync(scratch)[0], 'checkout', '.git')), true);
  const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
  assert.equal(result.outcome, 'stopped');
  assert.match(result.stop.reason, /probe stop unconfirmed: cannot read process groups/);
});

test('reconnect bisect aborts its active probe tree when it loses the launcher claim', { timeout: 15_000 }, async t => {
  const { marker, driverLock, start } = probeFixture(t);
  const { child, ready, exited, out, stderr } = start('hold-tree');
  await waitFor(() => existsSync(ready) || child.exitCode !== null);
  assert.ok(existsSync(ready), stderr());
  rmSync(marker);
  assert.deepEqual(await exited, [1, null], stderr());
  assert.throws(() => process.kill(Number(readFileSync(ready, 'utf8')), 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(Number(readFileSync(ready + '.leaf', 'utf8')), 0), { code: 'ESRCH' });
  assert.equal(existsSync(driverLock), false);
  const result = JSON.parse(readFileSync(join(out, 'result.json'), 'utf8'));
  assert.equal(result.outcome, 'stopped');
  assert.match(result.stop.reason, /HOST-BUSY marker is missing/);
});

test('backport removes the worktree when a patch fails after checkout', t => {
  const { directory, repo, hooks } = isolatedCheckout(t);
  const originalWorktrees = git(repo, 'worktree', 'list', '--porcelain');
  writeFileSync(join(hooks, 'post-checkout'), `#!/usr/bin/env bash
set -euo pipefail
printf '%s\\n' 'unexpected admission source' > server/src/messages/admission.rs
`, { mode: 0o755 });
  const worktree = join(directory, 'backport');
  assert.throws(() => prepareOldProbe(repo, worktree), /unexpected source for .*admission\.rs/);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(repo, 'worktree', 'list', '--porcelain'), originalWorktrees);
});
