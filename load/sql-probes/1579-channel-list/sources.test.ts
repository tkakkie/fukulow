import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { archiveRuntime } from './sources.ts';

test('archives the PostgreSQL init bind mounts with readable modes under umask 077', t => {
  const scratch = mkdtempSync(join(tmpdir(), 'fk1579-archive-'));
  t.after(() => rmSync(scratch, { recursive: true, force: true }));
  const source = join(scratch, 'source');
  const previous = process.umask(0o077);
  try { archiveRuntime(source, 'HEAD'); } finally { process.umask(previous); }

  const mode = (name: string) => statSync(join(source, 'deploy', name)).mode & 0o777;
  assert.equal(mode('init-db-roles.sh'), 0o755);
  assert.equal(mode('db-roles.sql'), 0o644);
  assert.equal(mode('db-role-settings.sql'), 0o644);
  assert.equal(mode('db-grants.sql'), 0o644);
});
