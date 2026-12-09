import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { placementGateFile } from './placement-gate.ts';
import { startStack } from './stack.ts';

test('gated startup tears down the stack when migration placement verification fails', async t => {
  const privateDir = mkdtempSync(join(tmpdir(), 'slice5-stack-'));
  const commands: string[][] = [];
  const docker = t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
    assert.equal(file, 'docker');
    assert.equal(args[0], 'compose');
    const command = args.slice(9);
    commands.push(command);
    return command[0] === 'ps' ? command.at(-1)! : '';
  });
  syncBuiltinESMExports();
  t.after(() => {
    docker.mock.restore();
    syncBuiltinESMExports();
    rmSync(privateDir, { recursive: true, force: true });
  });

  const failure = new Error('migration placement failed');
  const verified: string[] = [];
  await assert.rejects(startStack({
    id: 'test', project: 'slice5', source: privateDir, image: 'test', privateDir, burst: 1, refill: 1,
    ubuntu: {
      placement: { cgroup_parent: 'fukulow796.slice', cpuset: '2' },
      verifyMigration: true,
      verify(container, role, service) {
        assert.equal(role, 'server');
        assert.equal(service, container);
        verified.push(container);
        if (container === 'migrate') throw failure;
      },
    },
  }), error => error === failure);

  assert.deepEqual(verified, ['db', 'migrate']);
  assert.deepEqual(commands.filter(args => args[0] === 'up').map(args => args.at(-1)), ['db', 'migrate']);
  assert.deepEqual(commands.at(-1), ['down', '--volumes', '--remove-orphans']);
  assert.equal(existsSync(join(privateDir, 'migration-gate', placementGateFile)), false);
});

test('compose validation runs before any stack containers are created', async t => {
  const privateDir = mkdtempSync(join(tmpdir(), 'slice5-stack-'));
  const config = '{"services":{"db":{"cpus":8}}}';
  const commands: string[][] = [];
  const docker = t.mock.method(childProcess, 'execFileSync', (file: string, args: string[]) => {
    assert.equal(file, 'docker');
    assert.equal(args[0], 'compose');
    commands.push(args.slice(9));
    return config;
  });
  syncBuiltinESMExports();
  t.after(() => {
    docker.mock.restore();
    syncBuiltinESMExports();
    rmSync(privateDir, { recursive: true, force: true });
  });

  const failure = new Error('invalid CPU quota');
  await assert.rejects(startStack({id: 'test', project: 'slice5', source: privateDir, image: 'test', privateDir, burst: 1, refill: 1,
    ubuntu: {verify: () => assert.fail('Unexpected placement verification'), verifyMigration: true, checkCompose(rendered) {
      assert.equal(rendered, config);
      throw failure;
    }},
  }), error => error === failure);
  assert.deepEqual(commands, [['config', '--format', 'json']]);
});
