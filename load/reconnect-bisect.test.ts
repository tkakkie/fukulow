import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { constants, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { git, oldProbe, prepareOldProbe } from './reconnect-212/backport.ts';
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
  const revision = git(repo, '-c', 'user.name=Probe Test', '-c', 'user.email=probe@example.invalid',
    '-c', 'commit.gpgSign=false', 'commit-tree', git(repo, 'write-tree'), '-m', 'Synthetic probe fixture');
  git(repo, 'update-ref', 'HEAD', revision);
  // Resolve the backport's default revision within the fixture repository.
  git(repo, 'update-ref', `refs/tags/${oldProbe}`, revision);
  return { directory, repo, hooks };
}

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`reconnect bisect cleans up an active probe on ${signal}`, { timeout: 15_000 }, async t => {
    const { directory, repo } = isolatedCheckout(t);
    const originalWorktrees = git(repo, 'worktree', 'list', '--porcelain');
    const scratch = join(directory, 'scratch');
    const bin = join(directory, 'bin');
    const ready = join(directory, 'cargo.pid');
    const lock = join(repo, 'runs', 'HOST-BUSY');
    mkdirSync(scratch);
    mkdirSync(bin);
    writeFileSync(join(bin, 'cargo'), `#!/usr/bin/env node
const { renameSync, writeFileSync } = require('node:fs');
const ready = process.env.PROBE_READY;
writeFileSync(ready + '.tmp', String(process.pid));
renameSync(ready + '.tmp', ready);
setTimeout(() => process.exit(99), 30_000);
`, { mode: 0o755 });
    const cli = fileURLToPath(new URL('./reconnect-bisect.ts', import.meta.url));
    const driver = spawn(process.execPath, [cli, '--run', '--from', oldProbe, '--to', oldProbe,
      '--out', join(directory, 'out')], {
      cwd: repo, stdio: 'ignore',
      env: { ...process.env, TMPDIR: scratch, DATABASE_URL: 'unused-by-fake-cargo', PROBE_READY: ready,
        WORKERS: '2', ATTEMPTS: '2',
        PATH: [bin, dirname(process.execPath), process.env.PATH].join(delimiter) },
    });
    let cargoPid: number | undefined;
    t.after(() => {
      driver.kill('SIGKILL');
      if (!cargoPid) return;
      try {
        process.kill(cargoPid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    });
    const exited = once(driver, 'exit');
    const setupDeadline = AbortSignal.timeout(5_000);
    while (!existsSync(ready) && driver.exitCode === null && driver.signalCode === null) {
      await delay(10, undefined, { signal: setupDeadline });
    }
    assert.ok(existsSync(ready), 'fake Cargo reached the measurement');
    cargoPid = Number(readFileSync(ready, 'utf8'));
    assert.ok(existsSync(lock), 'the driver held the isolated host lock');
    assert.notEqual(git(repo, 'worktree', 'list', '--porcelain'), originalWorktrees);
    assert.ok(driver.kill(signal));
    assert.deepEqual({ exit: await exited, lock: existsSync(lock), scratch: readdirSync(scratch),
      worktrees: git(repo, 'worktree', 'list', '--porcelain') }, {
      exit: [128 + constants.signals[signal], null], lock: false, scratch: [], worktrees: originalWorktrees,
    });
  });
}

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
