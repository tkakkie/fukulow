import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { launcherClaim } from '../slice5/ubuntu-options.ts';
import { docker } from '../slice5/stack.ts';

export const label = 'io.fukulow.stage-w';

function ids(kind: 'container' | 'network', filter: string, run = docker) {
  return run(kind, 'ls', ...(kind === 'container' ? ['-a'] : []), '--no-trunc', '-q', '--filter', `label=${filter}`)
    .split('\n').filter(Boolean);
}

export function refuseLeftovers(run = docker) {
  assert.ok(!ids('container', label, run).length && !ids('network', label, run).length, 'Stage W Docker leftovers or another active run');
}

export function cleanup(owner: string, run = docker) {
  assert.match(owner, /^[a-f0-9]{32}$/);
  for (const kind of ['container', 'network'] as const) {
    for (const id of ids(kind, `${label}=${owner}`, run)) {
      assert.match(id, /^[a-f0-9]{64}$/);
      // Remove by immutable ID after reading its exact label back.
      const path = kind === 'container' ? '.Config.Labels' : '.Labels';
      assert.equal(run(kind, 'inspect', '--format', `{{index ${path} "${label}"}}`, id), owner);
      run(kind, 'rm', ...(kind === 'container' ? ['-f', '-v'] : []), id);
    }
  }
}

async function watch(owner: string) {
  assert.match(owner, /^[a-f0-9]{32}$/);
  const claim = launcherClaim(process.env);
  const checkClaim = () => assert.deepEqual(launcherClaim(process.env), claim, 'launcher claim changed');
  const requests = createInterface({input: process.stdin, crlfDelay: Infinity});
  process.stdout.on('error', () => requests.close());
  try {
    for await (const line of requests) {
      try {
        const {kind, args} = JSON.parse(line) as {kind: 'container' | 'network'; args: string[]};
        assert.ok(kind === 'container' || kind === 'network');
        checkClaim();
        const id = docker(kind, 'create', '--label', `${label}=${owner}`, ...args);
        process.stdout.write(JSON.stringify({id}) + '\n');
      } catch {
        process.stdout.write(JSON.stringify({error: 'Docker create failed'}) + '\n');
      }
    }
  } finally {
    checkClaim();
    cleanup(owner);
  }
}

export function ownership(checkClaim: () => void) {
  checkClaim();
  refuseLeftovers();
  const owner = randomUUID().replaceAll('-', '');
  // The watcher owns resource creation. EOF on the parent's pipe follows any in-flight create,
  // including when the coordinator is SIGKILLed between Docker allocation and its reply.
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), owner], {detached: true, stdio: ['pipe', 'pipe', 'inherit']});
  child.stdin.on('error', () => {});
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => code === 0 ? resolve() : reject(new Error('Docker cleanup watcher failed')));
  });
  void done.catch(() => {});
  const replies = createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const assertOwned = (kind: 'container' | 'network', id: string) => {
    checkClaim();
    assert.match(id, /^[a-f0-9]{64}$/);
    const path = kind === 'container' ? '.Config.Labels' : '.Labels';
    assert.equal(docker(kind, 'inspect', '--format', `{{index ${path} "${label}"}}`, id), owner, 'Stage W owner label changed');
  };
  return {owner, assertOwned, removeContainer(id: string) {
    assertOwned('container', id);
    docker('container', 'rm', '-f', '-v', id);
  }, async create(kind: 'container' | 'network', args: string[]) {
    checkClaim();
    child.stdin.write(JSON.stringify({kind, args}) + '\n');
    const line = await replies.next();
    assert.ok(!line.done, 'Docker cleanup watcher exited');
    const {id, error} = JSON.parse(line.value);
    assert.ok(!error && typeof id === 'string', error);
    assert.match(id, /^[a-f0-9]{64}$/);
    return id as string;
  }, async close() {
    child.stdin.end();
    await done;
  }};
}

if (import.meta.main) await watch(process.argv[2]);
