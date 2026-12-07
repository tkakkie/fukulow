// Read back effective process CPU placement on the #796 host.
import { readFileSync } from 'node:fs';
import { allowedCpus, cpuList, parseCpuList } from './cpusets.ts';
import { measuredCpus, measurementSlice, sets796 } from './frequency-layout.ts';

export type Role = 'client' | 'server' | 'helper' | 'postgres';
export type Placement = { pid: number; cgroup: string; affinity: number[]; cpuset: number[]; cpusetCgroup: string };
const readFile = (file: string) => readFileSync(file, 'utf8');
const cpuSet = (role: Role) => sets796[role === 'client' || role === 'helper' ? 'client' : 'server'];

export function checkPlacement(role: Role, pid: number | undefined, read = readFile): Placement {
  if (!pid || !Number.isSafeInteger(pid) || pid < 1) throw new Error(`${role} has no process id`);
  const affinity = allowedCpus(read(`/proc/${pid}/status`));
  const cgroup = /^0::(\/[^\n]+)$/m.exec(read(`/proc/${pid}/cgroup`))?.[1];
  if (!cgroup || !cgroup.startsWith(`/${measurementSlice}/`) || cgroup.split('/').some(part => part === '.' || part === '..')) {
    throw new Error(`${role} affinity ${cpuList(affinity)} in cgroup ${cgroup ?? 'missing'} is outside ${measurementSlice}`);
  }
  // Postgres must have its own Docker cpuset; the processes in the launch scope may inherit one.
  const { cpuset, cpusetCgroup } = effectiveCpuset(cgroup, role !== 'postgres', read);
  const expected = cpuSet(role);
  if (cpuList(affinity) !== cpuList(expected)) throw new Error(`${role} effective affinity ${cpuList(affinity)} differs from ${cpuList(expected)}`);
  if (cpuset.some(cpu => !measuredCpus.includes(cpu)) || expected.some(cpu => !cpuset.includes(cpu)) ||
    (role === 'postgres' && cpuList(cpuset) !== cpuList(expected))) {
    throw new Error(`${role} effective cpuset ${cpuList(cpuset)} does not match #796 placement`);
  }
  return { pid, cgroup, affinity, cpuset, cpusetCgroup };
}

// A cgroup has no cpuset files unless systemd enabled the controller for it, which it does
// for units that set AllowedCPUs (or their siblings). Without the file, a cgroup runs on its
// nearest ancestor's effective CPUs, as a fukulow668 scope does under fukulow796.slice.
function effectiveCpuset(cgroup: string, inherit: boolean, read: (file: string) => string) {
  const slice = `/${measurementSlice}`;
  for (let group = cgroup; ; group = group.slice(0, group.lastIndexOf('/'))) {
    let text: string;
    try { text = read(`/sys/fs/cgroup${group}/cpuset.cpus.effective`); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || !inherit) throw error;
      if (group === slice) break;
      continue;
    }
    return { cpuset: parseCpuList(text.trim()), cpusetCgroup: group };
  }
  throw new Error(`no cpuset.cpus.effective in ${cgroup} or its ancestors up to ${slice}`);
}

