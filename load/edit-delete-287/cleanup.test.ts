import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { claim } from '../startup-1367-diag/host.ts';
import { CleanupUnconfirmed, ownedProject, projectLabel } from './cleanup.ts';
import { interruptible, withScratch } from './local.ts';

const id = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
const otherOwner = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
const app = 'a'.repeat(64), db = 'b'.repeat(64), migrate = 'c'.repeat(64);
const colliding = 'a'.repeat(12) + 'd'.repeat(52);
const unrelated = 'e'.repeat(64);
const ownedResources = [app, db, migrate, 'network', 'volume'];
type Resource = { id: string; owner?: string; running?: boolean };

function fakeDocker(defaultShort = true) {
  const live = {container: [] as Resource[], network: [] as Resource[], volume: [] as Resource[]};
  const removed: string[] = [];
  const list = (rows: Resource[], showShort: boolean) => rows.map(row => showShort ? row.id.slice(0, 12) : row.id).join('\n');
  const cli = (args: string[]) => {
    const [kind, command, ...rest] = args;
    const showShort = defaultShort && !args.includes('--no-trunc');
    if (kind === 'ps') return list(live.container.filter(row => row.running), showShort);
    const rows = live[kind as keyof typeof live];
    if (command === 'ls') {
      assert.deepEqual(rest.slice(-2), ['--filter', `label=${projectLabel}=${id}`]);
      return list(rows.filter(row => row.owner === id && (kind !== 'container' || row.running || rest.includes('-a'))),
        kind === 'container' && showShort);
    }
    assert.equal(command, 'rm');
    for (const name of rest.filter(arg => arg !== '-fv')) {
      // Docker can resolve a short ID only when its prefix is unique.
      const matches = rows.filter(row => kind === 'container' ? row.id.startsWith(name) : row.id === name);
      assert.equal(matches.length, 1, `Expected an unambiguous Docker ID: ${name}`);
      const [row] = matches;
      rows.splice(rows.indexOf(row), 1);
      removed.push(row.id);
    }
    return '';
  };
  return {project: ownedProject(id, cli), live, removed};
}

const create = (live: ReturnType<typeof fakeDocker>['live']) => {
  live.container.push({id: app, owner: id, running: true}, {id: db, owner: id, running: true},
    {id: migrate, owner: id}, {id: colliding, owner: otherOwner, running: true});
  live.network.push({id: 'network', owner: id}, {id: 'foreign', owner: otherOwner});
  live.volume.push({id: 'volume', owner: id}, {id: 'foreign', owner: otherOwner});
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
  test('owned running containers pass when Docker defaults to short or full IDs', () => {
    for (const defaultShort of [true, false]) {
      const {project, live} = fakeDocker(defaultShort);
      live.container.push({id: app, owner: id, running: true}, {id: db, owner: id, running: true});
      assert.deepEqual(project.foreignRunningContainers(), []);
    }
  });

  for (const [kind, foreign] of [['colliding', colliding], ['unrelated', unrelated]] as const) {
    for (const owner of [undefined, otherOwner]) {
      test(`flags only the ${kind} foreign ID ${owner ? 'with another owner label' : 'without an owner label'}`, () => {
        for (const defaultShort of [true, false]) {
          const {project, live} = fakeDocker(defaultShort);
          live.container.push({id: app, owner: id, running: true}, {id: foreign, owner, running: true});
          assert.deepEqual(project.foreignRunningContainers(), [foreign]);
        }
      });
    }
  }

  test('scoped resources are removed on success and on failure', async () => {
    for (const fail of [false, true]) {
      const {project, live, removed} = fakeDocker();
      const doing = project.run(async () => {
        create(live);
        if (fail) throw new Error('fixture failed');
      });
      if (fail) await assert.rejects(doing, /fixture failed/);
      else await doing;
      assert.deepEqual(removed, ownedResources);
      assert.deepEqual(live.container.map(row => row.id), [colliding]);
      assert.deepEqual(live.network.map(row => row.id), ['foreign']);
      assert.deepEqual(live.volume.map(row => row.id), ['foreign']);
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
      assert.deepEqual(readFileSync(join(parent, 'removed'), 'utf8').split(','), ownedResources);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      rmSync(parent, {recursive: true, force: true});
    }
  });
}
