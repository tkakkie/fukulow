import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { claim } from '../startup-1367-diag/host.ts';
import { CleanupUnconfirmed, ownedProject } from './cleanup.ts';
import { interruptible, withScratch } from './local.ts';

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

function fakeDocker() {
  const live = {container: new Set<string>(), network: new Set<string>(), volume: new Set<string>()};
  const removed: string[] = [];
  const cli = ([kind, command, ...rest]: string[]) => {
    const rows = live[kind as keyof typeof live];
    if (command === 'ls') {
      assert.deepEqual(rest.slice(-2), ['--filter', `label=io.fukulow.edit-delete-287=${id}`]);
      return [...rows].filter(name => name !== 'foreign').join('\n');
    }
    for (const name of rest.filter(arg => arg !== '-fv')) {
      assert.notEqual(name, 'foreign');
      assert.ok(rows.delete(name));
      removed.push(name);
    }
    return '';
  };
  return {project: ownedProject(id, cli), live, removed};
}

const create = (live: ReturnType<typeof fakeDocker>['live']) => {
  for (const [kind, rows] of Object.entries(live)) { rows.add(kind); rows.add('foreign'); }
};

if (process.argv[2] === '--cleanup-child') {
  const parent = process.argv[3], lock = join(parent, 'HOST-BUSY');
  const {project, live, removed} = fakeDocker();
  try {
    await interruptible(signal => withScratch(parent, async scratch => {
      const hold = claim(scratch, lock);
      try {
        await project.run(async () => {
          create(live);
          process.send?.('ready');
          await delay(60_000, undefined, {signal});
        });
      } finally { hold.release(); }
    }));
  } catch (error) {
    assert.match(String(error), /AbortError|Interrupted/);
    writeFileSync(join(parent, 'removed'), removed.join(','));
  }
  process.disconnect?.();
} else {
  test('scoped resources are removed on success and on failure', async () => {
    for (const fail of [false, true]) {
      const {project, live, removed} = fakeDocker();
      const doing = project.run(async () => {
        create(live);
        if (fail) throw new Error('fixture failed');
      });
      if (fail) await assert.rejects(doing, /fixture failed/);
      else await doing;
      assert.deepEqual(removed, ['container', 'network', 'volume']);
      for (const remaining of Object.values(live)) assert.deepEqual([...remaining], ['foreign']);
    }
  });

  test('unconfirmed resource deletion fails closed', async () => {
    let remaining = false;
    const project = ownedProject(id, ([kind, command]) => {
      if (command === 'rm') throw new Error('daemon unavailable');
      return remaining && kind === 'volume' ? 'owned-volume' : '';
    });
    await assert.rejects(project.run(async () => { remaining = true; }), CleanupUnconfirmed);
  });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) test(`removes owned resources, scratch and host lock on ${signal}`, async () => {
    const parent = mkdtempSync(join(tmpdir(), 'edit-delete-test-'));
    const child = fork(new URL('./cleanup.test.ts', import.meta.url), ['--cleanup-child', parent], {execArgv: []});
    const finished = once(child, 'exit');
    try {
      const [message] = await once(child, 'message');
      assert.equal(message, 'ready');
      assert.ok(existsSync(join(parent, 'HOST-BUSY')));
      child.kill(signal);
      assert.deepEqual(await finished, [0, null]);
      assert.deepEqual(readdirSync(parent), ['removed']);
      assert.equal(readFileSync(join(parent, 'removed'), 'utf8'), 'container,network,volume');
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      rmSync(parent, {recursive: true, force: true});
    }
  });
}
