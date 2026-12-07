import assert from 'node:assert/strict';
import { statfsSync, writeFileSync } from 'node:fs';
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

export function diskHeadroom(path: string, required: number) {
  const {bavail, bsize} = statfsSync(path);
  const free = bavail * bsize;
  assert.ok(Number.isSafeInteger(free) && free >= required, `disk preflight requires ${required} bytes, available ${free}`);
  return free;
}

export function startHost(output: string) {
  const launch = claim();
  localDocker();
  const info = readDockerInfo();
  preflightHost(info, output);
  const before = bootSnapshot();
  assert.deepEqual(bootProblems(before), []);
  const boot = checkBootConditions();
  const record = localHost(output);
  assert.deepEqual(ubuntuHostProblems(record), []);
  assert.equal(hostPlacement().problem, undefined, 'wrong #796 CPU placement');
  writeFileSync(join(output, 'host.json'), JSON.stringify({launch, info, before, boot, record}, null, 2));
  const checkClaim = () => assert.deepEqual(claim(), launch, 'launcher claim changed');
  return {
    checkClaim,
    check(allowed: string[], idle = true) {
      checkClaim();
      assert.deepEqual(ubuntuHostProblems(localHost(output)), []);
      assert.equal(hostPlacement().problem, undefined);
      checkIdle(allowed, idle, loadavg()[2], command('ps', ['-Ao', 'pid=,command=']), docker('ps', '--no-trunc', '-q'), process.pid);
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

export function checkIdle(allowed: string[], idle: boolean, load15: number, ps: string, containers: string, pid: number) {
  assert.ok(!idle || load15 < maxLoad15, 'host load average above launcher limit');
  assert.deepEqual(workers(ps, pid), [], 'other workers are running');
  assert.ok(containers.split('\n').filter(Boolean).every(id => allowed.includes(id)), 'other containers are running');
}
