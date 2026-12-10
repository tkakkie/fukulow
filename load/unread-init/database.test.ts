import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { Session } from './database.ts';

test('an already-aborted Session never spawns a child', () => {
  const reason = new Error('cost cap');
  assert.throws(() => new Session('test', 'test', 'postgres', AbortSignal.abort(reason),
    () => assert.fail('spawned after abort')), error => error === reason);
});

for (const duringClose of [false, true]) {
  test(`Session kills its child when aborted ${duringClose ? 'during' : 'before'} close`, { timeout: 5000 }, async t => {
    const controller = new AbortController();
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
    t.after(() => { child.kill('SIGKILL'); });
    const session = new Session('test', 'test', 'postgres', controller.signal, () => child);
    const exited = once(child, 'close');
    const reason = new Error('cost cap');
    const rejected = assert.rejects(session.query('SELECT 1;'), error => error === reason);

    let closing = duringClose ? session.close() : undefined;
    controller.abort(reason);
    child.stdin.emit('error', Object.assign(new Error('broken pipe'), { code: 'EPIPE' }));
    closing ??= session.close();

    await rejected;
    await closing;
    assert.equal(child.signalCode, 'SIGKILL');
    assert.deepEqual(await exited, [null, 'SIGKILL']);
  });
}

test('a cost Session refuses queries after the child is killed by a signal', { timeout: 5000 }, async t => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  t.after(() => { child.kill('SIGKILL'); });
  const session = new Session('test', 'test', 'postgres', new AbortController().signal, () => child);
  const exited = once(child, 'close');
  child.kill('SIGKILL');
  assert.deepEqual(await exited, [null, 'SIGKILL']);
  assert.throws(() => session.query('SELECT 1;'), /session closed/);
});
