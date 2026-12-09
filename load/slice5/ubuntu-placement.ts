import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { allowedCpus, cpuList, parseCpuList } from '../harness-core/cpusets.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';
import { measurementSlice, sets796 } from '../harness-core/frequency-layout.ts';
import type { OnOutput, RunChild } from './child.ts';
import { placementGateCommand, placementGateFile, placementGateMount } from './placement-gate.ts';
import { command, docker, sleep } from './stack.ts';
import { workloadLabelArgs } from './ubuntu-options.ts';

type Role = 'server' | 'client';
export type Placement = { name: string; role: Role; expected: number[]; configured?: number[]; effective?: number[]; process?: number[]; cgroup?: string; parent?: string; problem?: string };
export type VerifyPlacement = (name: string, role: Role) => void;

export const composePlacement = { cgroup_parent: measurementSlice, cpuset: cpuList(sets796.server) };
export const placementInspectFormat = '[{{.State.Pid}},{{json .HostConfig.CpusetCpus}},{{json .HostConfig.CgroupParent}},{{json .Id}}]';
export class PlacementError extends Error {}

export function placementProblem(entry: Placement) {
  const expected = cpuList(entry.expected);
  if (entry.parent !== measurementSlice || !entry.cgroup?.startsWith(`/${measurementSlice}/`) ||
    [entry.configured, entry.effective, entry.process].some(cpus => !cpus || cpuList(cpus) !== expected)) {
    return 'container cgroup or process cpuset mismatch';
  }
}

export function verifyContainer(name: string, role: Role, save: (entry: Placement) => void,
  inspect = docker, read = (path: string) => readFileSync(path, 'utf8'), expected = sets796[role]) {
  const entry: Placement = { name, role, expected };
  try {
    const [pid, configured, parent, id] = JSON.parse(inspect('inspect', '--format', placementInspectFormat, name));
    entry.parent = parent;
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error('container is not running');
    entry.configured = parseCpuList(configured);
    entry.cgroup = /^0::(\/.*)$/m.exec(read(`/proc/${pid}/cgroup`))?.[1];
    if (!/^[a-f0-9]{64}$/.test(id) || entry.cgroup !== `/${measurementSlice}/docker-${id}.scope`) throw new Error('container is outside the measurement slice');
    entry.effective = parseCpuList(read(`/sys/fs/cgroup${entry.cgroup}/cpuset.cpus.effective`).trim());
    entry.process = allowedCpus(read(`/proc/${pid}/status`));
    entry.problem = placementProblem(entry);
  } catch {
    entry.problem = 'container cpuset readback unavailable or outside the measurement slice';
  }
  save(entry);
  if (entry.problem) throw new PlacementError(`INVALID placement for ${name || role}: ${entry.problem}`);
  return entry;
}

// Keep the container's initial process in place until the host reads back its effective masks.
// The verified shell replaces itself with the workload, preserving its process affinity.
export async function runPlacedClient(o: { name: string; dir: string; options: string[]; image: string; argv: string[];
  run: RunChild; verify: VerifyPlacement; timeoutMs: number; onOutput?: OnOutput; createEnv?: NodeJS.ProcessEnv }) {
  const gate = join(o.dir, placementGateFile);
  let started: ReturnType<RunChild> | undefined;
  let stopped = false;
  try {
    command('docker', ['create', '--name', o.name, '--pull', 'never', ...workloadLabelArgs, ...containerCpuArgs('client'),
      '-v', `${o.dir}:${placementGateMount}:ro`, ...o.options, '--entrypoint', '/bin/sh', o.image,
      '-c', placementGateCommand, 'slice5-client', ...o.argv], undefined, o.createEnv);
    started = o.run('docker', ['start', '--attach', o.name], { name: o.name, timeoutMs: o.timeoutMs, onOutput: o.onOutput })
      .finally(() => { stopped = true; });
    void started.catch(() => {});
    for (let i = 0; i < 100 && !stopped; i++) {
      if (docker('inspect', '--format', '{{.State.Running}}', o.name) === 'true') {
        o.verify(o.name, 'client');
        writeFileSync(gate, '', { flag: 'wx' });
        return await started;
      }
      await sleep(50);
    }
    throw new Error('client container did not start for cpuset verification');
  } finally {
    try { docker('rm', '-f', o.name); } catch (error) {
      if (!/\bNo such container\b/i.test(String((error as { stderr?: string })?.stderr ?? ''))) throw error;
    } finally {
      await started?.catch(() => {});
      rmSync(gate, { force: true });
    }
  }
}
