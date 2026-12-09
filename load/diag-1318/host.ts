import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadavg } from 'node:os';
import { maxLoad15, workers } from '../launcher/launcher.ts';
import { command, docker } from '../slice5/stack.ts';
import { bootProblems, bootSnapshot, checkBootConditions, hostPlacement, localHost, preflightHost,
  readDockerInfo, ubuntuHostProblems } from '../slice5/ubuntu-host.ts';
import { launcherClaim } from '../slice5/ubuntu-options.ts';
import { verifyContainer } from '../slice5/ubuntu-placement.ts';

function claim() {
  const held = launcherClaim(process.env);
  assert.equal(basename(held.marker), 'HOST-BUSY');
  assert.equal(basename(dirname(held.marker)), 'runs');
  return held;
}

export function startHost(output: string) {
  const launch = claim();
  localDocker();
  const info = readDockerInfo();
  const parent = dirname(output);
  preflightHost(info, parent);
  const before = bootSnapshot();
  assert.deepEqual(bootProblems(before), []);
  const boot = checkBootConditions();
  const record = localHost(parent);
  assert.deepEqual(ubuntuHostProblems(record), []);
  assert.equal(hostPlacement().problem, undefined, 'wrong #796 CPU placement');
  const checkClaim = () => assert.deepEqual(claim(), launch, 'launcher claim changed');
  return {
    checkClaim,
    record() {
      writeFileSync(join(output, 'host.json'), JSON.stringify({launch, info, before, boot, record}, null, 2));
    },
    check(allowed: string[], idle = true, requireRunning = false) {
      checkClaim();
      assert.deepEqual(ubuntuHostProblems(localHost(output)), []);
      assert.equal(hostPlacement().problem, undefined);
      const containerPids = allowed.length ? docker('inspect', '--format', '{{.State.Pid}}', ...allowed).split('\n') : [];
      const load15 = loadavg()[2], ps = command('ps', ['-Ao', 'pid=,command=']);
      const containers = docker('ps', '--no-trunc', '-q');
      if (requireRunning) assert.ok(allowed.every(id => containers.split('\n').includes(id)), 'required container stopped');
      checkIdle(allowed, idle, load15, ps, containers, process.pid, containerPids);
    },
    verify(id: string, role: 'server' | 'client') {
      verifyContainer(id, role, placement => writeFileSync(join(output, `placement-${id}.json`), JSON.stringify(placement)));
    },
    dockerRoot: info.rootDir,
  };
}

export function localDocker(env: NodeJS.ProcessEnv = process.env, run = docker) {
  const endpoint = env.DOCKER_CONTEXT || !env.DOCKER_HOST
    ? run('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}')
    : env.DOCKER_HOST;
  assert.match(endpoint, /^unix:\/\/\//, 'Stage W requires a local Docker socket');
}

export function checkIdle(allowed: string[], idle: boolean, load15: number, ps: string, containers: string, pid: number, containerPids: string[] = []) {
  assert.ok(!idle || load15 < maxLoad15, 'host load average above launcher limit');
  assert.deepEqual(workers(ps, pid).filter(line => !containerPids.includes(line.split(/\s+/, 1)[0])), [], 'other workers are running');
  assert.ok(containers.split('\n').filter(Boolean).every(id => allowed.includes(id)), 'other containers are running');
}
