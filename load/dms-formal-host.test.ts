import assert from 'node:assert/strict';
import { chmodSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { makeDbInitFilesAccessible } from './dms-formal-host.ts';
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
