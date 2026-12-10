import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatHostBusy } from '../launcher/host-busy.ts';

const [fixtureHeader] = readFileSync(new URL('./fixtures/statements-a.sql', import.meta.url), 'utf8').split(/\r?\n/, 1);
const candidate = /^-- Arm A \(([a-f0-9]{40})\)$/.exec(fixtureHeader)?.[1] ?? '';
assert.ok(candidate, 'Arm A fixture must name a full candidate SHA');

test('the runner rejects a stale candidate fixture before looking up the run directory', t => {
  const cwd = mkdtempSync(join(tmpdir(), '629-stale-fixture-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const staleCandidate = (candidate.startsWith('0') ? '1' : '0') + candidate.slice(1);
  const result = spawnSync(process.execPath,
    [fileURLToPath(new URL('./run.ts', import.meta.url)), '--calibrate', '--candidate', staleCandidate],
    { cwd, encoding: 'utf8', env: { ...process.env, FUKULOW_HOST_BUSY: '' } });
  assert.equal(result.status, 1);
  assert.match(result.stderr,
    new RegExp(`fixtures/statements-a\\.sql.*${staleCandidate}.*${candidate}.*Regenerate the fixture`));
});

test('formal requires a go comment before reaching the shared HOST-BUSY claim', t => {
  const cwd = mkdtempSync(join(tmpdir(), '629-run-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--template=', cwd]);
  mkdirSync(join(cwd, 'runs'));
  const marker = join(cwd, 'runs', 'HOST-BUSY');
  writeFileSync(marker, 'existing run\n');
  const path = fileURLToPath(new URL('./run.ts', import.meta.url));
  const run = (mode: string, ...args: string[]) =>
    spawnSync(process.execPath, [path, mode, '--candidate', candidate, ...args],
      { cwd, encoding: 'utf8', env: { ...process.env, FUKULOW_HOST_BUSY: '' } });
  for (const mode of ['--formal-pr6']) {
    for (const args of [[], ['--go'], ['--go', 'yes'], ['--go', 'https://github.com/tkakkie/fukulow/issues/629']]) {
      const result = run(mode, ...args);
      assert.equal(result.status, 1);
      assert.match(result.stderr, /Usage:/);
      assert.doesNotMatch(result.stderr, /HOST-BUSY/);
    }
    const approved = run(mode, '--go', 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1');
    assert.equal(approved.status, 1);
    assert.match(approved.stderr, process.platform === 'darwin' ? /HOST-BUSY exists/ : /launcher.*HOST-BUSY/);
  }
  // P-R3 stays unrunnable until its write workload PR lands, whatever the go.
  const pr3 = run('--formal-pr3', '--go', 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1');
  assert.equal(pr3.status, 1);
  assert.match(pr3.stderr, /--formal-pr3 is disabled/);
  assert.doesNotMatch(pr3.stderr, /HOST-BUSY/);
  assert.match(run('--formal', '--go', 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1').stderr, /Usage:/);
  assert.equal(readFileSync(marker, 'utf8'), 'existing run\n');
});

test('each formal suite refuses a go already recorded by the other suite', t => {
  const root = mkdtempSync(join(tmpdir(), '629-go-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  execFileSync('git', ['init', '--quiet', '--template=', cwd]);
  const runs = join(process.platform === 'linux' ? root : cwd, 'runs');
  const prior = join(runs, 'reactions-629-prior');
  mkdirSync(prior, { recursive: true });
  const env = { ...process.env };
  if (process.platform === 'linux') {
    const file = join(runs, 'HOST-BUSY');
    writeFileSync(file, formatHostBusy('test', ['test'], new Date(), 'test-session'));
    Object.assign(env, { FUKULOW_HOST_BUSY: file, FUKULOW_LAUNCH_JOB: 'test', FUKULOW_LAUNCH_SESSION: 'test-session' });
  }
  const path = fileURLToPath(new URL('./run.ts', import.meta.url));
  const go = 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1';
  for (const [mode, suite, other] of [['--formal-pr6', 'P-R6', 'P-R3']]) {
    writeFileSync(join(prior, 'configuration.json'), JSON.stringify({ go, suite: other }));
    const run = () => spawnSync(process.execPath, [path, mode, '--candidate', candidate, '--go', go],
      { cwd, encoding: 'utf8', env });
    const crossSuite = run();
    assert.equal(crossSuite.status, 1);
    assert.ok(crossSuite.stderr.includes(`Go already recorded for ${other}`), crossSuite.stderr);
    writeFileSync(join(prior, 'configuration.json'), JSON.stringify({ go, suite }));
    const repeated = run();
    assert.equal(repeated.status, 1);
    assert.ok(repeated.stderr.includes(`Go already used for ${suite}`), repeated.stderr);
  }
});

test('Ubuntu requires the output directly under the launcher marker directory', { skip: process.platform !== 'linux' }, t => {
  const root = mkdtempSync(join(tmpdir(), '629-out-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, 'repo');
  const marker = join(root, 'runs', 'HOST-BUSY');
  const output = join(root, 'runs', 'reactions-629-output');
  mkdirSync(cwd);
  mkdirSync(output, { recursive: true });
  const claim = formatHostBusy('test', ['test'], new Date(), 'test-session');
  writeFileSync(marker, claim);
  const run = (out: string) => spawnSync(process.execPath,
    [fileURLToPath(new URL('./run.ts', import.meta.url)), '--calibrate', '--candidate', candidate],
    { cwd, encoding: 'utf8', env: { ...process.env, FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: 'test',
      FUKULOW_LAUNCH_SESSION: 'test-session', FUKULOW_629_OUT: out } });
  assert.match(run(join(cwd, 'runs', 'reactions-629-output')).stderr, /directly under the directory holding HOST-BUSY/);
  assert.match(run(join(output, 'reactions-629-nested')).stderr, /directly under the directory holding HOST-BUSY/);
  assert.match(run(output).stderr, /EEXIST/);
  assert.equal(readFileSync(marker, 'utf8'), claim);
});

test('the read-only check CLI requires --host-busy', () => {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL('../launch.ts', import.meta.url)),
    '--check-reactions-629', 'a'.repeat(40), '--chain-dir', '.'], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /--check-reactions-629 CANDIDATE --chain-dir DIRECTORY --host-busy PATH/);
});
