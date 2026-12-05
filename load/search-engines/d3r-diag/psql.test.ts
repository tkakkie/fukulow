import assert from 'node:assert/strict';
import test from 'node:test';
import { appSessionSettings } from '../manifest.ts';
import { dockerExecArguments } from './psql.ts';

test('withPsql passes the frozen app statement timeout to docker exec', () => {
  assert.deepEqual(dockerExecArguments({container: 'test-container', database: 'test_db'}), [
    'exec', '-i', '-e', 'LC_ALL=C', '-e', `PGOPTIONS=-c statement_timeout=${appSessionSettings.statement_timeout}`,
    'test-container', 'psql', '-XqAt', '-F', '\t', '-v', 'ON_ERROR_STOP=1', '-v', 'VERBOSITY=sqlstate',
    '-U', 'fukulow_app', '-d', 'test_db',
  ]);
});
