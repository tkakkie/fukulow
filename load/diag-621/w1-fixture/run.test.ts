import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const run = (out: string, ...args: string[]) => spawnSync(process.execPath,
  [fileURLToPath(new URL('run.ts', import.meta.url)), '--out', out, ...args],
  { encoding: 'utf8', env: { ...process.env, PATH: '' } });

test('W1 dry runs print the chosen build plan without Docker or an OUT write', t => {
  const parent = mkdtempSync(join(tmpdir(), 'fukulow-w1-plan-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const out = join(parent, 'new fixture');
  for (const [scale, base, batch] of [['full', 400_000, 18_000], ['small', 4_000, 180]] as const) {
    const result = run(out, '--dry-run', '--scale', scale);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`W1 fixture plan \\(${scale}\\)`));
    assert.ok(result.stdout.includes(out));
    assert.match(result.stdout, /postgres@sha256:[0-9a-f]{64} on 127\.0\.0\.1::5432 with max_wal_size=8GB, jit=off/);
    const orderedSteps = ['server/migrations/*.sql then deploy/db-grants.sql', `Load ${base} base Messages`,
      'Backfill base terms in 8 partitions', `Load 10 churn batches of ${batch} Sends`, 'Load 90 tie Messages',
      '224 scoped Channels', 'pg_dump -Fc', 'Remove the container and its volume',
      'fixture.dump, case.json, fixture-meta.json'];
    let offset = -1;
    for (const step of orderedSteps) {
      const next = result.stdout.indexOf(step);
      assert.ok(next > offset, `Missing or misplaced step: ${step}`);
      offset = next;
    }
    assert.equal(existsSync(out), false);
  }
});

test('W1 CLI accepts an empty OUT and refuses a non-empty OUT before doing work', t => {
  const out = mkdtempSync(join(tmpdir(), 'fukulow-w1-out-'));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  assert.equal(run(out, '--dry-run').status, 0);
  assert.deepEqual(readdirSync(out), []);
  writeFileSync(join(out, '.existing'), 'keep');
  for (const args of [[], ['--dry-run']]) {
    const result = run(out, ...args);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /Refusing non-empty OUT directory/);
    assert.equal(result.stdout, '');
    assert.deepEqual(readdirSync(out), ['.existing']);
  }
});
