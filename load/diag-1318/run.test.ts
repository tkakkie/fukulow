import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Docker-backed setup modes require the launcher claim before any Docker command', t => {
  const dir = mkdtempSync(join(tmpdir(), 'stage-w-'));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const run = (...args: string[]) => spawnSync(process.execPath, [fileURLToPath(new URL('run.ts', import.meta.url)), ...args], {
    env: {PATH: dir}, encoding: 'utf8', timeout: 5000,
  });
  const offline = run('--check');
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(JSON.parse(offline.stdout).stage, 'Stage W');
  for (const [i, args] of [
    ['--preflight'],
    ['--preflight', '--preflight-rate', '50', '--preflight-seconds', '10', '--wal-budget-gb', '1'],
    ['--rehearsal'],
  ].entries()) {
    const out = join(dir, String(i));
    const result = run(...args, '--out', out, '--fixture', dir, '--fixture-sha256', '0'.repeat(64),
      '--app-image', 'sha256:' + '0'.repeat(64));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /held launcher claim/);
    assert.equal(JSON.parse(readFileSync(join(out, 'status.json'), 'utf8')).status, 'INVALID');
  }
});
