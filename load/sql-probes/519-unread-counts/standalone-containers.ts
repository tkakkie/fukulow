import { readFileSync } from 'node:fs';
import { cpuList, parseCpuList, type CpuSets } from '../../harness-core/cpusets.ts';
import { containerCpuArgs } from '../../harness-core/frequency-container-args.ts';
import { measurementSlice } from '../../harness-core/frequency-layout.ts';
import { serverImageArgs } from './frequency-containers.ts';
import { workloadCgroup } from './frequency-housekeeping.ts';

const sharedCpus = (sets: CpuSets) => [...sets.server, ...sets.client].sort((a, b) => a - b);
const readText = (path: string) => readFileSync(path, 'utf8');

export function standaloneServerArgs(sets?: CpuSets) {
  if (!sets) return serverImageArgs();
  // Standalone runs exec psql and pgbench in the server container over its local Unix socket.
  const placement = containerCpuArgs('server');
  const cpuset = placement.indexOf('--cpuset-cpus');
  if (cpuset === -1) throw new Error('container CPU arguments are missing --cpuset-cpus');
  return [...placement.with(cpuset + 1, cpuList(sharedCpus(sets))), ...serverImageArgs(sets.server)];
}

export function requireMeasurementSlice(sets: CpuSets, read = readText) {
  const path = `/sys/fs/cgroup/${measurementSlice}/cpuset.cpus.effective`;
  let mask: string;
  let effective: Set<number>;
  try {
    mask = read(path).trim();
    effective = new Set(mask ? parseCpuList(mask) : []);
  } catch (error) {
    throw new Error(`cannot read ${measurementSlice} effective cpuset at ${path}`, { cause: error });
  }
  const missing = sharedCpus(sets).filter(cpu => !effective.has(cpu));
  if (missing.length) {
    throw new Error(`${measurementSlice} effective cpuset (${mask || 'empty'}) excludes requested CPUs ${cpuList(missing)}`);
  }
}

export function sharedContainerCpuReadback(inspect: string, sets: CpuSets, read = readText) {
  const [id, pid] = inspect.trim().split(' ');
  const cgroup = workloadCgroup(pid, read);
  if (!/^[a-f0-9]{64}$/.test(id) || cgroup !== `/${measurementSlice}/docker-${id}.scope`) {
    throw new Error(`shared container is outside ${measurementSlice}`);
  }
  const effective = parseCpuList(read(`/sys/fs/cgroup${cgroup}/cpuset.cpus.effective`).trim());
  const requested = cpuList(sharedCpus(sets));
  if (cpuList(effective) !== requested) {
    throw new Error(`shared container effective cpuset is ${cpuList(effective)}, requested ${requested}`);
  }
  return { cgroup, effective };
}
