import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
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
  assert.equal(createHash('sha256').update(offline.stdout).digest('hex'),
    'c085f3187ec163e35950dd492fb06f2c8c307c4ad54ac49bc03247eeb8132059');
  assert.match(run('--wal-check', '--check').stderr, /exactly one/);
  const residual = run('--check', '--residual');
  assert.equal(residual.status, 0, residual.stderr);
  assert.deepEqual(JSON.parse(residual.stdout).maxWalSizeGB, [1, 16, 16, 1, 16, 1, 1, 16]);
  assert.match(run('--wal-check', '--preflight-receipt', 'preflight.json').stderr, /only for --run/);
  assert.match(run('--wal-check', '--resume', 'windows.json', '--resume-sha256', '0'.repeat(64)).stderr, /paired --run/);
  for (const flag of ['--preflight-rate', '--preflight-seconds']) assert.match(run('--preflight', flag, '50').stderr, /Unknown option/);
  for (const [i, args] of [
    ['--preflight', '--wal-budget-gb', '1'],
    ['--wal-check', '--wal-budget-gb', '1'],
    ['--wal-check', '--residual', '--wal-budget-gb', '1'],
    ['--rehearsal', '--residual', '--wal-budget-gb', '1'],
    ['--prepare'],
    ['--rehearsal'],
  ].entries()) {
    const out = join(dir, String(i));
    const result = run(...args, '--out', out, '--fixture', dir, '--fixture-sha256', '0'.repeat(64),
      '--app-image', 'sha256:' + '0'.repeat(64));
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /held launcher claim/);
    assert.equal(existsSync(out), false);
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
