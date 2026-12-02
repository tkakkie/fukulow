import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandTimeoutError } from '../bench.ts';
import { timeouts } from '../runtime.ts';
import { cleanup, names, waitForBackfillExtraction } from './cluster.ts';

test('restored startup waits for the extraction marker', async () => {
  let elapsed = 0;
  const steps: string[] = [];
  await waitForBackfillExtraction('server', false, (program, args, timeout) => {
    assert.equal(program, 'docker');
    assert.equal(timeout, timeouts.psql - elapsed);
    steps.push(args[0]);
    if (args[0] === 'inspect') return 'true';
    assert.deepEqual(args.slice(0, 4), ['exec', 'server', 'sh', '-c']);
    assert.match(args[4], /test -e \/tmp\/backfill-extracted/);
    return elapsed ? 'extracted' : '';
  }, () => elapsed, async ms => { elapsed += ms; });
  assert.deepEqual(steps, ['exec', 'inspect', 'exec']);
});

test('extraction past its deadline fails before another probe', async () => {
  let elapsed = 0;
  const probes: string[] = [];
  await assert.rejects(waitForBackfillExtraction('server', false, (_program, args) => {
    assert.ok(elapsed < timeouts.psql);
    probes.push(args[0]);
    return args[0] === 'inspect' ? 'true' : '';
  }, () => elapsed, async ms => { elapsed += ms; }), /Backfill extraction did not finish within 900000 ms/);
  assert.equal(elapsed, timeouts.psql);
  assert.equal(probes.length, 2 * timeouts.psql / 1_000);
});

test('a stalled Docker probe reports the extraction deadline', async () => {
  await assert.rejects(waitForBackfillExtraction('server', false, () => {
    throw new CommandTimeoutError('docker exec timed out');
  }, () => 0, async () => assert.fail('must not retry a timed-out probe')),
  /Backfill extraction did not finish within 900000 ms/);
});

test('a container exit during extraction fails immediately with the last log lines', async () => {
  const calls: string[][] = [];
  await assert.rejects(waitForBackfillExtraction('server', true, (program, args) => {
    calls.push([program, ...args]);
    if (args[0] === 'exec') throw new Error('docker exec failed');
    if (args[0] === 'inspect') return 'false';
    return 'tar: write error: No space left on device';
  }, () => 0, async () => assert.fail('must not poll again after exit')),
  /Backfill extraction did not finish: container server exited during extraction\ntar: write error/);
  assert.deepEqual(calls, [
    ['docker', 'exec', 'server', 'sh', '-c', 'if test -e /tmp/backfill-extracted; then printf extracted; fi'],
    ['docker', 'inspect', '--format', '{{.State.Running}}', 'server'],
    ['sh', '-c', 'docker logs --tail 20 "$1" 2>&1', 'sh', 'server'],
  ]);
});

test('a full-size extraction failure omits container output from the error', async () => {
  await assert.rejects(waitForBackfillExtraction('server', false, (_program, [action]) => {
    if (action === 'exec') return '';
    assert.equal(action, 'inspect');
    return 'false';
  }, () => 0, async () => assert.fail('must not poll again after exit')), {
    message: 'Backfill extraction did not finish: container server exited during extraction',
  });
});

test('Phase A cleanup gives removal more time and verifies the owned resources are gone', () => {
  const resources = names();
  for (const keepVolume of [false, true]) {
    const present = new Map([
      ['container', new Set([resources.server, 'unowned'])],
      ['volume', new Set([resources.data, resources.socket])],
      ['network', new Set([resources.network])],
    ]);
    const run = (program: string, [kind, action, ...args]: string[], timeout: number) => {
      assert.equal(program, 'docker');
      const group = present.get(kind);
      assert.ok(group);
      if (action === 'ls') {
        assert.equal(timeout, timeouts.cleanup);
        return [...group].join('\n');
      }
      assert.equal(action, 'rm');
      assert.equal(timeout, 180_000);
      const name = args.at(-1);
      assert.ok(name && group.has(name) && name !== 'unowned');
      if (!keepVolume || name !== resources.data) group.delete(name);
      return '';
    };
    if (keepVolume) assert.throws(() => cleanup(resources, run), /Owned Phase A resources remain/);
    else cleanup(resources, run);
    assert.deepEqual([...present.values()].map(group => [...group]), [['unowned'], keepVolume ? [resources.data] : [], []]);
  }
});
