import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs, { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import os, { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { before, test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { placementGateFile } from '../slice5/placement-gate.ts';
import type { Placement } from '../slice5/ubuntu-placement.ts';
import type { Seeded } from './fixture.ts';
import { parseRunArgs, selectRun as selectPlan } from './run-selection.ts';

export { parseRunArgs };
export function selectRun(values: Parameters<typeof selectPlan>[0]) {
  const selected = selectPlan(values);
  return { ...selected, orderedSteps: selected.orderedSteps.filter(step => step.part === 'D' && step.arm === 'baseline') };
}
export const buildFixture = (): Seeded => ({
  data: { organization: 'org', otherOrganization: 'other', reader: 'reader', owner: 'owner',
    channels: ['channel'], generation: 'gen', mentionBody: 'message',
    chain: { channel: 'channel', root: 'root', topics: ['source', 'destination'], size: 2, version: 4 } },
  tokens: [],
});
export const head = () => 0;
export const committedMoves = () => assert.fail('baseline does not Move');
export const committedMoveOperations = () => assert.fail('baseline does not Move');
export const committedMessagesSql = () => assert.fail('smoke does not capture PostgreSQL diagnostics');

const commit = '0'.repeat(40);
const ids = { db: 'd'.repeat(64), migrate: 'e'.repeat(64), app: 'a'.repeat(64), k6: 'c'.repeat(64) };
type Service = keyof typeof ids;
const pids = ['db', 'migrate', 'app', 'k6'] as Service[];
const server = '2,4,6,10,12,14', client = '1,3,5,9,11,13', slice = 'fukulow796.slice';
let docker: (args: string[]) => string;
let bootCheck: (args: string[]) => { status: number };
let workload: () => string;
let build: () => string;

export function execFileSync(file: string, args: string[]) {
  if (file === 'make') return build();
  if (file === 'git') return args.includes('ls-files') ? '' : commit;
  assert.equal(file, 'docker');
  return docker(args);
}
export const execFile = Object.assign(() => assert.fail('expected promisified execFile'), {
  [promisify.custom]: async (file: string, args: string[]) => ({ stdout: execFileSync(file, args), stderr: '' }),
});
export const spawnSync = (_file: string, args: string[]) => bootCheck(args);
export function spawn(file: string, args: string[]) {
  assert.equal(file, 'docker');
  docker(args);
  const child = Object.assign(new EventEmitter(), { pid: 42, stdout: new PassThrough(), stderr: new PassThrough() });
  setImmediate(() => {
    child.stdout.end(workload());
    child.stderr.end();
    child.emit('close', 0, null);
  });
  return child;
}

let main: typeof import('./run.ts').main;
before(async () => {
  const children = ['/move/run.ts', '/move/placement.ts', '/slice5/stack.ts', '/slice5/ubuntu-host.ts'];
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      const parent = context.parentURL ?? '';
      if ((specifier === 'node:child_process' && children.some(file => parent.endsWith(file))) ||
        (parent.endsWith('/move/run.ts') && ['./fixture.ts', './run-selection.ts'].includes(specifier)))
        return { url: import.meta.url, shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });
  try { ({ main } = await import('./run.ts')); } finally { hooks.deregister(); }
});

type Failure = 'system.slice' | 'wrong cpuset' | 'unreadable';
async function run(t: TestContext, host: NodeJS.Platform, failure?: Failure, bootExit = 0) {
  const dir = mkdtempSync(join(tmpdir(), 'move-placement-'));
  const out = join(dir, 'out');
  const previousExit = process.exitCode;
  const active = new Set<string>();
  const calls: string[][] = [];
  const checked: Service[] = [];
  const bootCalls: string[][] = [];
  const summary = () => JSON.stringify({ started: Date.now(), lanes: {} });
  let override: { services: Record<string, { labels: Record<string, string>; cpuset?: string; cgroup_parent?: string; volumes?: string[]; entrypoint?: string[] }> };
  let clientGate: string | undefined;
  let launches = 0;
  let builds = 0;
  const read = fs.readFileSync;
  t.mock.method(os, 'platform', () => host);
  // run.ts keeps darwin scratch in /private/tmp (Docker Desktop shares it); Linux CI has no such directory.
  const makeTemp = fs.mkdtempSync;
  t.mock.method(fs, 'mkdtempSync', (prefix: string, ...args: unknown[]) =>
    Reflect.apply(makeTemp, fs, [prefix.startsWith('/private/tmp/') ? join(dir, prefix.slice('/private/tmp/'.length)) : prefix, ...args]));
  t.mock.method(fs, 'readFileSync', (path: string, ...args: unknown[]) => {
    if (typeof path !== 'string') return Reflect.apply(read, fs, [path, ...args]);
    if (path === '/proc/sys/kernel/random/boot_id') return 'boot';
    const proc = /^\/proc\/(\d+)\/(cgroup|status)$/.exec(path);
    if (proc) {
      const service = pids[Number(proc[1]) - 1];
      const group = failure === 'system.slice' && service === 'app' ? 'system.slice' : slice;
      if (proc[2] === 'cgroup') return `0::/${group}/docker-${ids[service]}.scope\n`;
      if (service === 'k6' && failure === 'unreadable') throw new Error('readback denied');
      return `Cpus_allowed_list:\t${service === 'k6' ? client : server}\n`;
    }
    if (path.startsWith('/sys/fs/cgroup/')) {
      if (path.includes(ids.db) && failure === 'wrong cpuset') return '2,4\n';
      return path.includes(ids.k6) ? client : server;
    }
    return Reflect.apply(read, fs, [path, ...args]);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    process.exitCode = previousExit;
    rmSync(dir, { recursive: true, force: true });
  });
  bootCheck = args => { bootCalls.push(args); return { status: bootExit }; };
  build = () => { builds++; return 'k6-image'; };
  workload = () => {
    if (!existsSync(clientGate!)) return '';
    launches++;
    return `MOVE_RESULT ${summary()}\n`;
  };
  docker = args => {
    calls.push(args);
    const [command, operation, , format, name] = args;
    switch (command) {
      case 'image': return format.includes('Architecture') ? 'k6-id amd64' : JSON.stringify({ id: 'app-image', revision: commit });
      case 'compose': {
        const [op, ...rest] = args.slice(9);
        const service = rest.at(-1) as Service;
        if (op === 'up') {
          override = JSON.parse(readFileSync(args[8], 'utf8'));
          for (const member of service in ids ? [service] : ['app', 'db', 'migrate'] as const) active.add(ids[member]);
          return '';
        }
        if (op === 'ps') return ids[service];
        if (op === 'port') return '127.0.0.1:12345';
        if (op === 'down') {
          for (const member of ['app', 'db', 'migrate'] as const) active.delete(ids[member]);
          return '';
        }
        break;
      }
      case 'wait': {
        const gate = override!.services.migrate.volumes![0].split(':')[0];
        assert.ok(existsSync(join(gate, placementGateFile)));
        assert.equal(checked.at(-1), 'migrate');
        return '0';
      }
      case 'inspect': {
        if (args[2] === '{{.Image}}') return 'app-image';
        if (args[2] === '{{.State.Running}}') return 'true';
        const container = args[3];
        const service = pids.find(member => ids[member] === container) ?? 'k6';
        checked.push(service);
        return JSON.stringify([pids.indexOf(service) + 1, service === 'k6' ? client : server, slice, ids[service]]);
      }
      case 'exec': return 'usage_usec 40\ncpu 1 2 3 4 5 6 7 8\n';
      case 'create': {
        active.add(args[2]);
        clientGate = join(args[args.indexOf('-v') + 1].split(':')[0], placementGateFile);
        assert.ok(!existsSync(clientGate));
        return ids.k6;
      }
      case 'start': return '';
      case 'run': launches++; return `MOVE_RESULT ${summary()}\n`;
      case 'rm': active.delete(args[2]); return '';
      case 'container':
        if (operation === 'ls') return [...active].join('\n');
        assert.ok(args.slice(4).every(id => active.delete(id)));
        return '';
      case 'network':
      case 'volume': return '';
    }
    return assert.fail(`unexpected docker args ${JSON.stringify(args)}`);
  };
  const execution = main(['--out', out, '--commit', commit, '--image', 'app-image', '--smoke']);
  if (bootExit) await assert.rejects(execution, /boot-796.ts check must exit 0/);
  else await execution;
  const load = (file: string) => JSON.parse(readFileSync(join(out, file), 'utf8'));
  assert.deepEqual([...active], []);
  return { calls, checked, bootCalls, builds, launches, override: override!, status: load('status.json'),
    harnessHashes: existsSync(join(out, 'metadata.json')) ? load('metadata.json').harnessHashes : undefined,
    results: load('results.json'), placement: existsSync(join(out, 'placement.json')) ? load('placement.json').containers as Placement[] : undefined };
}

test('Linux Move checks the boot setup and saves a live readback for every job container', async t => {
  const r = await run(t, 'linux');
  assert.equal(r.bootCalls.length, 1);
  assert.deepEqual(r.bootCalls[0].slice(0, 3), ['load/harness-core/boot-796.ts', 'check', '--measurement-user']);
  assert.deepEqual(r.checked, ['db', 'migrate', 'app', 'k6']);
  for (const file of ['load/harness-core/cpusets.ts', 'load/slice5/ubuntu-options.ts', 'load/harness-core/host-record.ts',
    'load/harness-core/thermal.ts', 'load/launcher/host-busy.ts']) {
    assert.match(r.harnessHashes[file], /^[a-f0-9]{64}$/, file);
  }
  assert.deepEqual(r.placement?.map(row => [row.role, row.configured, row.effective, row.process, row.parent, row.problem]),
    ['server', 'server', 'server', 'client'].map(role => {
      const cpus = (role === 'server' ? server : client).split(',').map(Number);
      return [role, cpus, cpus, cpus, slice, undefined];
    }));
  for (const service of Object.values(r.override.services)) {
    assert.equal(service.cpuset, server);
    assert.equal(service.cgroup_parent, slice);
    assert.equal(service.labels['io.fukulow.load'], 'slice5-ubuntu');
    assert.ok(service.labels['io.fukulow.move.run']);
    assert.equal(service.labels['io.fukulow.move.step'], 'D-2-r1-baseline');
  }
  const create = r.calls.find(args => args[0] === 'create')!;
  assert.deepEqual(create.slice(create.indexOf('--cgroup-parent'), create.indexOf('--cgroup-parent') + 4),
    ['--cgroup-parent', slice, '--cpuset-cpus', client]);
  assert.deepEqual(create.slice(-5), ['slice5-client', 'k6', 'run', '--quiet', 'load/move/workload-k6.ts']);
  assert.ok(create.includes('io.fukulow.move.step=D-2-r1-baseline'));
  assert.ok(create.includes('BASE_URL=http://app:8080'));
  assert.ok(create.includes('REQUEST_TIMEOUT_SECONDS=10'));
  assert.ok(create.includes('MOVE_SMOKE=1'));
  assert.equal(r.launches, 1);
  assert.equal(r.status.sampling, true);
});

for (const failure of ['system.slice', 'wrong cpuset', 'unreadable'] as const) {
  test(`Linux Move invalidates ${failure} before sampling and cleans the stack`, async t => {
    const r = await run(t, 'linux', failure);
    assert.equal(r.launches, 0);
    assert.equal(r.status.sampling, false);
    assert.equal(r.status.outcome, 'setup-failure');
    assert.equal(r.status.evidence, false);
    assert.match(r.results.results[0].attempts[0].problem, /^INVALID placement/);
    assert.ok(r.placement?.at(-1)?.problem);
    if (failure === 'unreadable') {
      assert.ok(r.calls.some(args => args[0] === 'container' && args[1] === 'rm'));
      assert.ok(r.calls.some(args => args[0] === 'rm' && args[2].endsWith('-k6')));
    } else {
      assert.ok(r.calls.some(args => args[0] === 'compose' && args[9] === 'down'));
    }
  });
}

test('Linux Move stops before building or launching when the boot check fails', async t => {
  const r = await run(t, 'linux', undefined, 1);
  assert.equal(r.bootCalls.length, 1);
  assert.equal(r.builds, 0);
  assert.equal(r.status.lastStage, 'boot-796 check');
  assert.equal(r.status.sampling, false);
  assert.ok(!r.calls.some(args => ['compose', 'create', 'run'].includes(args[0])));
});

test('darwin Move sends no placement options and uses the Docker run path', async t => {
  const r = await run(t, 'darwin');
  assert.deepEqual(r.bootCalls, []);
  assert.deepEqual(r.checked, []);
  assert.equal(r.placement, undefined);
  for (const service of Object.values(r.override.services)) {
    assert.equal(service.cpuset, undefined);
    assert.equal(service.cgroup_parent, undefined);
    assert.equal(service.labels['io.fukulow.load'], undefined);
  }
  const generator = r.calls.find(args => args[0] === 'run')!;
  assert.deepEqual(generator.slice(0, 3), ['run', '--rm', '--name']);
  assert.deepEqual(generator.slice(-4), ['k6-image', 'run', '--quiet', 'load/move/workload-k6.ts']);
  assert.ok(generator.every(arg => !['--cpuset-cpus', '--cgroup-parent'].includes(arg)));
  assert.ok(!r.calls.some(args => args[0] === 'create'));
  assert.equal(r.launches, 1);
});
