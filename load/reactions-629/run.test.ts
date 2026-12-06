import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('formal requires a go comment before reaching the shared HOST-BUSY claim', t => {
  const cwd = mkdtempSync(join(tmpdir(), '629-run-test-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '--quiet', '--template=', cwd]);
  mkdirSync(join(cwd, 'runs'));
  const marker = join(cwd, 'runs', 'HOST-BUSY');
  writeFileSync(marker, 'existing run\n');
  const path = fileURLToPath(new URL('./run.ts', import.meta.url));
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [path, '--formal', '--candidate', 'a'.repeat(40), ...args], { cwd, encoding: 'utf8' });
  for (const args of [[], ['--go'], ['--go', 'yes'], ['--go', 'https://github.com/tkakkie/fukulow/issues/629']]) {
    const result = run(...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Usage:/);
    assert.doesNotMatch(result.stderr, /HOST-BUSY/);
  }
  const approved = run('--go', 'https://github.com/tkakkie/fukulow/issues/629#issuecomment-1');
  assert.equal(approved.status, 1);
  assert.match(approved.stderr, /HOST-BUSY exists/);
  assert.equal(readFileSync(marker, 'utf8'), 'existing run\n');
});
