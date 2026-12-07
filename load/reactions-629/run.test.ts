import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatHostBusy } from '../launcher/host-busy.ts';

test('formal requires a go comment before reaching the shared HOST-BUSY claim', t => {
  const cwd = mkdtempSync(join(tmpdir(), '629-run-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--template=', cwd]);
  mkdirSync(join(cwd, 'runs'));
  const marker = join(cwd, 'runs', 'HOST-BUSY');
  writeFileSync(marker, 'existing run\n');
  const path = fileURLToPath(new URL('./run.ts', import.meta.url));
  const run = (mode: string, ...args: string[]) =>
    spawnSync(process.execPath, [path, mode, '--candidate', 'a'.repeat(40), ...args], { cwd, encoding: 'utf8' });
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
  const cwd = mkdtempSync(join(tmpdir(), '629-go-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--template=', cwd]);
  const prior = join(cwd, 'runs', 'reactions-629-prior');
  mkdirSync(prior, { recursive: true });
  const env = { ...process.env };
  if (process.platform === 'linux') {
    const file = join(cwd, 'runs', 'HOST-BUSY');
    writeFileSync(file, formatHostBusy('test', ['test'], new Date(), 'test-session'));
    Object.assign(env, { FUKULOW_HOST_BUSY: file, FUKULOW_LAUNCH_JOB: 'test', FUKULOW_LAUNCH_SESSION: 'test-session' });
  }
  const path = fileURLToPath(new URL('./run.ts', import.meta.url));
  const go = 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1';
  for (const [mode, suite, other] of [['--formal-pr6', 'P-R6', 'P-R3']]) {
    writeFileSync(join(prior, 'configuration.json'), JSON.stringify({ go, suite: other }));
    const run = () => spawnSync(process.execPath, [path, mode, '--candidate', 'a'.repeat(40), '--go', go],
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
