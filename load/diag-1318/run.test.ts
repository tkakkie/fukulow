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
  for (const flag of ['--preflight-rate', '--preflight-seconds']) assert.match(run('--preflight', flag, '50').stderr, /Unknown option/);
  for (const [i, args] of [
    ['--preflight', '--wal-budget-gb', '1'],
    ['--prepare'],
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

test('preflight uses fresh normal windows, runs once per arm, and returns no verdict input', async () => {
  const {runPreflight} = await import('./plan.ts');
  const calls: unknown[][] = [];
  assert.equal(await runPreflight(async (...args) => { calls.push(args); return {p99: 100}; }), undefined);
  assert.deepEqual(calls, ['D0', 'D1a', 'D2'].map(arm => [{rate: 250, arm, repeat: 1}, 300]));
  const attempted: string[] = [];
  await assert.rejects(runPreflight(async ({arm}) => {
    attempted.push(arm);
    if (arm === 'D1a') throw new Error('closing VACUUM failed');
  }), /closing VACUUM failed/);
  assert.deepEqual(attempted, ['D0', 'D1a']);
});
