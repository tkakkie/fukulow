import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { withSession } from './session.ts';

const stage = 'W1 snapshot: warm-up Q1 sweep 2';
const statement = "SELECT 'private query value';";
const connection = 'postgresql://fake_user:fake_password@container/fake_db';
const query = (sql: (text: string) => Promise<string>) => sql(statement);

function failWith(diagnostic: string) {
  return withSession('container', connection, false, stage, query, (file, args) => {
    assert.equal(file, 'docker');
    assert.ok(args.includes('VERBOSITY=sqlstate'));
    return spawn(process.execPath, ['-e', `
      process.stdin.once('data', sql => {
        process.stdout.end();
        process.stderr.end(${JSON.stringify(diagnostic)} + sql + ${JSON.stringify(connection)},
          () => process.exit(3));
      });
    `]);
  });
}

test('57014 reports only the snapshot stage and SQLSTATE', async () => {
  await assert.rejects(failWith('ERROR:  57014\n'),
    {message: `${stage}: psql SQLSTATE 57014`});
});

test('another SQLSTATE survives a bounded stderr tail without raw diagnostics', async () => {
  await assert.rejects(failWith('noise\n'.repeat(1000) + 'psql:<stdin>:2: ERROR:  42P01\n'),
    {message: `${stage}: psql SQLSTATE 42P01`});
});

test('an expired stderr line falls back to a redacted exit code', async () => {
  await assert.rejects(failWith('ERROR:  42P01\n' + 'noise\n'.repeat(1000)),
    {message: `${stage}: psql exit code 3`});
});

test('a fired timer reports the 900 s kill without SQL text', {timeout: 3000}, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const result = withSession('container', connection, true, stage, query, (_file, args) => {
    assert.ok(args.includes('PGOPTIONS=-c statement_timeout=10000'));
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    t.after(() => { child.kill('SIGKILL'); });
    return child;
  });
  const rejected = assert.rejects(result, {message: `${stage}: psql 900 s kill`});
  t.mock.timers.tick(900_000);
  await rejected;
});
