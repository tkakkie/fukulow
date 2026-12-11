import { chmodSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { allowedCpus, cpuList, parseCpuList } from './harness-core/cpusets.ts';
import { measuredCpus, measurementSlice, sets796 } from './harness-core/frequency-layout.ts';
import { containerCpuArgs } from './harness-core/frequency-container-args.ts';
import { placementGateCommand, placementGateFile, placementGateMount } from './slice5/placement-gate.ts';
import { placementInspectFormat, PlacementError, verifyContainer, type Placement } from './slice5/ubuntu-placement.ts';

export class UbuntuPreflightError extends Error {}
export type PlacementDocker = (args: string[]) => Promise<string>;
type Read = (path: string) => string;
const readText: Read = path => readFileSync(path, 'utf8');

export function ubuntuCpuLayout(read = readText) {
  const check = (name: string, expected: number[], readCpus: () => number[]) => {
    let actual: number[];
    try { actual = readCpus(); }
    catch { throw new UbuntuPreflightError(`Cannot read #796 ${name} CPU affinity`); }
    if (cpuList(actual) !== cpuList(expected))
      throw new UbuntuPreflightError(`#796 ${name} CPUs are ${cpuList(actual)}; expected ${cpuList(expected)}`);
    return actual;
  };
  const cgroupCpus = (group: string) => parseCpuList(read(`/sys/fs/cgroup/${group}/cpuset.cpus.effective`).trim());
  return {
    coordinator: check('coordinator', sets796.housekeeping, () => allowedCpus(read('/proc/self/status'))),
    daemon: check('Docker daemon', sets796.housekeeping, () => cgroupCpus('system.slice/docker.service')),
    measurement: check('measurement slice', measuredCpus, () => cgroupCpus(measurementSlice)),
  };
}

export async function recordPlacement(docker: PlacementDocker, name: string, role: Placement['role'],
  save: (entry: Placement) => void, read = readText) {
  // A failed inspect still goes through the shared verifier and leaves a failure record.
  const info = await docker(['inspect', '--format', placementInspectFormat, name]).catch(() => '');
  return verifyContainer(name, role, save, () => info, read);
}

export function initPlacementGate(directory: string) {
  mkdirSync(directory);
  // The workload user may differ from the user running the harness.
  chmodSync(directory, 0o755);
  return {
    mount: `${directory}:${placementGateMount}:ro`,
    command: ['-c', placementGateCommand, 'dm-formal'],
    open: () => writeFileSync(join(directory, placementGateFile), '', { flag: 'wx' }),
  };
}

async function startWithPlacement<T>(name: string, docker: PlacementDocker, start: () => Promise<T>,
  verify: () => Promise<unknown>, open: () => void) {
  let attachSettled = false;
  let running: Promise<T> | undefined;
  try {
    running = start().finally(() => { attachSettled = true; });
    void running.catch(() => {});
    for (let i = 0; i < 100 && !attachSettled; i++) {
      if ((await docker(['inspect', '--format', '{{.State.Running}}', name])).trim() === 'true') {
        await verify();
        open();
        return await running;
      }
      await delay(50);
    }
    throw new PlacementError('Container did not start for placement verification');
  } catch (error) {
    // The Docker CLI can exit while the daemon still owns the container.
    try {
      await docker(['rm', '-fv', name]);
      await running?.catch(() => {});
    } catch { /* Keep the startup error for the caller's cleanup path. */ }
    throw error;
  }
}

export async function runUbuntuContainer<T>(o: {
  directory: string; name: string; role: Placement['role']; options: string[]; image: string; command: string[];
  docker: PlacementDocker; attach: (args: string[]) => Promise<T>; save: (entry: Placement) => void; read?: Read;
}) {
  const gate = initPlacementGate(o.directory);
  let failed = false;
  try {
    await o.docker(['create', '--name', o.name, '--pull=never', ...containerCpuArgs(o.role), ...o.options,
      '-v', gate.mount, '--entrypoint', '/bin/sh', o.image, ...gate.command, ...o.command]);
    return await startWithPlacement(o.name, o.docker, () => o.attach(['start', '--attach', o.name]),
      () => recordPlacement(o.docker, o.name, o.role, o.save, o.read), gate.open);
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    try { rmSync(o.directory, { recursive: true, force: true }); }
    catch (error) { if (!failed) throw error; }
  }
}

// The Docker scope ID changes between valid arms. Match the parent and each CPU
// mask, and check each raw scope against its own Docker ID when one is available.
export function placementConditions(entry: Placement | undefined, role: Placement['role'], id?: string) {
  const scope = typeof entry?.cgroup === 'string' ? entry.cgroup.split('/').at(-1) : undefined;
  if (!entry || entry.problem !== undefined || entry.role !== role ||
    !Array.isArray(entry.expected) || cpuList(entry.expected) !== cpuList(sets796[role]) ||
    !validPlacementConditions(entry, role) ||
    !scope || !/^docker-[a-f0-9]{64}\.scope$/.test(scope) || entry.cgroup !== `/${measurementSlice}/${scope}` ||
    (id !== undefined && entry.cgroup !== `/${measurementSlice}/docker-${id}.scope`))
    throw new PlacementError(`Missing or invalid Ubuntu ${role} placement evidence`);
  return { role, parent: entry.parent, configured: entry.configured, effective: entry.effective, process: entry.process };
}

export function validPlacementConditions(value: unknown, role: Placement['role']) {
  if (!value || typeof value !== 'object') return false;
  const entry = value as Placement;
  const expected = cpuList(sets796[role]);
  return entry.role === role && entry.parent === measurementSlice &&
    [entry.configured, entry.effective, entry.process].every(cpus =>
      Array.isArray(cpus) && cpus.every(Number.isInteger) && cpuList(cpus) === expected);
}

type ServiceObservation = { identity?: {id?: string}; proxy?: {id?: string}; placement?: {service?: Placement;proxy?: Placement} };
export function servicePlacementConditions(observation: ServiceObservation | undefined, role: 'app' | 'db') {
  if (!observation?.identity?.id || (role === 'app' && !observation.proxy?.id))
    throw new PlacementError(`Missing Ubuntu ${role} container identity for placement evidence`);
  const service = placementConditions(observation.placement?.service,'server',observation.identity.id);
  return role === 'app'
    ? { service, caddy:placementConditions(observation.placement?.proxy,'server',observation.proxy?.id) }
    : { service };
}
