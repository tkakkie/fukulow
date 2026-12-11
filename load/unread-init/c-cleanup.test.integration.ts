import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { boundedDocker, cancelBackends, removeContainer } from './c-cleanup.ts';
import { superviseC } from './c-supervisor.ts';

test('a C watchdog cancels PostgreSQL, rolls back its open transaction, and removes the owned container',
    { timeout: 60_000 }, async t => {
  const out = mkdtempSync(join(tmpdir(), '1330c-postgres-'));
  const container = `fukulow-1330c-test-${randomUUID()}`;
  const capture = { out, repo: out, common: out, revision: 'test', pinnedNode: process.versions.node,
    dirty: '', temp: join(out, 'tmp'), container };
  t.after(async () => {
    await removeContainer(container, performance.now() + 5000, false);
    rmSync(out, { recursive: true, force: true });
  });
  const deps = {
    entry: new URL('./fixtures/bounded-worker.ts', import.meta.url),
    cancelBackends,
    async removeContainer(name: string, deadline: number, mayBeStarting: boolean) {
      const result = await boundedDocker(['exec', '-i', name, 'psql', '-XqAt', '-U', 'postgres'], deadline,
        'SELECT count(*) FROM probe;');
      assert.equal(result, '0');
      await removeContainer(name, deadline, mayBeStarting);
    },
  };
  assert.equal(await superviseC(capture, ['postgres', 'access', '2000'], 45_000, 25_000, null, deps), 1);
  const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
  assert.equal(manifest.limit, 'timed arm');
  assert.equal(manifest.cleanup.verified, true, manifest.cleanup.error);
  const { blockers, cancelled, terminated, remaining } = manifest.cleanup.backends;
  assert.match(blockers, /"application_name": "1330c-test-writer"/);
  assert.match(blockers, /"wait_event": "PgSleep"/);
  assert.match(cancelled, /\|t/);
  assert.match(terminated, /\|t/);
  assert.equal(remaining, '');
  const worker = Number(readFileSync(join(out, 'worker-pid'), 'utf8'));
  assert.throws(() => process.kill(-worker, 0), { code: 'ESRCH' });
  const owned = await boundedDocker(['ps', '-a', '--filter', `name=^/${container}$`, '-q'], performance.now() + 5000);
  assert.equal(owned, '');
});
