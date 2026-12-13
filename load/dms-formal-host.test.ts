import assert from 'node:assert/strict';
import { chmodSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { databaseGuardSql, makeDbInitFilesAccessible, rlsExemptTables } from './dms-formal-host.ts';
import { temporary } from './dms-formal-run-fixture.ts';

test('Ubuntu makes the PostgreSQL init shell script executable and the SQL files readable across UIDs', t => {
  const directory = temporary(t);
  for (const mask of [0o077, 0o027]) {
    const files = ['init-db-roles.sh', 'db-roles.sql', 'db-role-settings.sql', 'db-grants.sql'];
    for (const name of files) {
      const path = join(directory, name);
      writeFileSync(path, '');
      chmodSync(path, (name.endsWith('.sh') ? 0o777 : 0o666) & ~mask);
    }
    makeDbInitFilesAccessible(directory);
    assert.deepEqual(files.map(name => statSync(join(directory, name)).mode & 0o777),
      [0o755, 0o644, 0o644, 0o644]);
  }
});

test('database RLS guard exempts exactly the public tables the server schema guard exempts', () => {
  const schema = readFileSync(new URL('../server/tests/schema.rs', import.meta.url), 'utf8');
  const block = schema.match(/AND NOT \(n\.nspname = 'public' AND c\.relname IN \(([\s\S]*?)\n\s*\)\)/);
  assert.ok(block, 'RLS exemption list not found in server/tests/schema.rs');
  const exempt = [...block[1].matchAll(/^\s*'([a-z_]+)'/gm)].map(m => m[1]);
  assert.deepEqual([...rlsExemptTables].sort(), exempt.sort());
  for (const table of exempt) assert.ok(databaseGuardSql.includes(`'${table}'`), table);
});
