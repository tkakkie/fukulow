import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { test } from 'node:test';
import { withSession, type SessionSql } from './session.ts';
import { cancellation, sessionEvidence, type SessionEvidence } from './session-evidence.ts';

const stage = 'W1 snapshot: warm-up Q1 sweep 2';
const group = `${stage}: execute page`;
const statement = "SELECT 'private query value';";
const connection = 'postgresql://fake_user:fake_password@container/fake_db';
const query = (sql: (text: string, label: string) => Promise<string>) => sql(statement, 'execute page');
const evidence = (): SessionEvidence => ({snapshots: [], other: [], failures: [], omitted: 0});

function failWith(diagnostic: string) {
  return withSession('container', connection, false, stage, query, (file, args) => {
    assert.equal(file, 'docker');
    assert.ok(args.includes('VERBOSITY=verbose'));
    return spawn(process.execPath, ['-e', `
      process.stdin.once('data', sql => {
        process.stdout.end();
        process.stderr.end(${JSON.stringify(diagnostic)} + sql + ${JSON.stringify(connection)},
          () => process.exit(3));
      });
    `]);
  });
}

test('cancellations require an exact PostgreSQL primary message and SQLSTATE pair', () => {
  for (const [reason, state, message] of [
    ['statement_timeout', '57014', 'canceling statement due to statement timeout'],
    ['lock_timeout', '55P03', 'canceling statement due to lock timeout'],
    ['idle_in_transaction_timeout', '25P03', 'terminating connection due to idle-in-transaction timeout'],
    ['transaction_timeout', '25P04', 'terminating connection due to transaction timeout'],
    ['user_request', '57014', 'canceling statement due to user request'],
    ['other_57014', '57014', 'unrecognized cancellation'],
    ['other', '55P03', 'canceling statement due to lock timeout with private suffix'],
    ['other', '42P01', 'canceling statement due to statement timeout'],
  ]) assert.deepEqual(cancellation(`psql:<stdin>:2: ERROR:  ${state}:  ${message}\r\n`, 3, false), {reason, sqlstate: state});
  assert.deepEqual(cancellation('docker failed to start', null, false), {reason: 'exit_code', exitCode: null});
});

test('a failing statement records its snapshot step and elapsed time without SQL or secrets', async () => {
  const trace = evidence();
  await assert.rejects(sessionEvidence.run(trace, () => failWith(
    'ERROR:  57014:  canceling statement due to statement timeout\nDETAIL: private detail\n')),
  {message: `${group}: psql SQLSTATE 57014 (statement_timeout)`});
  assert.equal(trace.failures.length, 1);
  const [event] = trace.failures;
  assert.equal(event.stage, group);
  assert.deepEqual(event.failure, {reason: 'statement_timeout', sqlstate: '57014'});
  assert.ok(event.startedMonoMs >= 0 && event.elapsedMs > 0);
  assert.equal(event.elapsedMs, event.endedMonoMs - event.startedMonoMs);
  for (const secret of [statement, connection, 'private query value', 'fake_password', 'private detail']) {
    assert.ok(!JSON.stringify(trace).includes(secret));
  }
});

test('a successful statement records its snapshot step without rows or SQL', async () => {
  const trace = evidence();
  const times: [number, number][] = [];
  const observed = (sql: SessionSql) => sql(statement, 'execute page', (sent, completed) => times.push([sent, completed]));
  const result = await sessionEvidence.run(trace, () => withSession('container', connection, false, stage, observed, () =>
    spawn(process.execPath, ['-e', `process.stdin.once('data', () => console.log('private row\\nD3R_QUERY_DONE'))`])));
  assert.equal(result, 'private row');
  assert.equal(trace.snapshots[0].stage, group);
  assert.equal(trace.snapshots[0].elapsedMs, trace.snapshots[0].endedMonoMs - trace.snapshots[0].startedMonoMs);
  assert.equal(times.length, 1);
  const [[sent, completed]] = times;
  assert.ok(trace.snapshots[0].startedMonoMs <= sent && sent < completed && completed <= trace.snapshots[0].endedMonoMs);
  assert.ok(!JSON.stringify(trace).includes('private'));
});

test('another SQLSTATE survives a bounded stderr tail without raw diagnostics', async () => {
  await assert.rejects(failWith('noise\n'.repeat(1000) + 'psql:<stdin>:2: ERROR:  42P01: private relation name\n'),
    {message: `${group}: psql SQLSTATE 42P01 (other)`});
});

test('an expired stderr line falls back to a redacted exit code', async () => {
  await assert.rejects(failWith('ERROR:  42P01: private relation name\n' + 'noise\n'.repeat(1000)),
    {message: `${group}: psql exit code 3`});
});

test('a fired timer reports the 900 s kill without SQL text', {timeout: 3000}, async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const trace = evidence();
  const result = sessionEvidence.run(trace, () => withSession('container', connection, true, stage, query, (_file, args) => {
    assert.ok(args.includes('PGOPTIONS=-c statement_timeout=10000'));
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    t.after(() => { child.kill('SIGKILL'); });
    return child;
  }));
  const rejected = assert.rejects(result, {message: `${group}: psql 900 s kill`});
  t.mock.timers.tick(900_000);
  await rejected;
  assert.deepEqual(trace.failures[0].failure, {reason: 'timer_fired'});
});
