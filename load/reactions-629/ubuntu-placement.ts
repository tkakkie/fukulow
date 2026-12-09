import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { posix } from 'node:path';
import { allowedCpus, cpuList, parseCpuList } from '../harness-core/cpusets.ts';
import { measuredCpus, measurementSlice, sets796 } from '../harness-core/frequency-layout.ts';
import { hostPlacement } from '../slice5/ubuntu-host.ts';
import { placementProblem, verifyContainer, type Placement } from '../slice5/ubuntu-placement.ts';
import { boundedExec, checkBudget, commandBudget, type CommandBudget } from './bounded-exec.ts';
import type { HostStack } from './host-profile.ts';
import { parseProcessStat, unifiedCgroup } from './linux-process-cpu.ts';

const inspectFormat = '[{{.State.Pid}},{{json .HostConfig.CpusetCpus}},{{json .HostConfig.CgroupParent}},{{json .Id}}]';
const read = (path: string) => readFileSync(path, 'utf8');
const housekeeping = cpuList(sets796.housekeeping);

export function housekeepingProblem(placement: ReturnType<typeof hostPlacement>,
  processes: { effective: number[]; threads: number[][] }[]) {
  if (placement.problem || cpuList(placement.measured) !== cpuList(measuredCpus) ||
      processes.some(p => cpuList(p.effective) !== housekeeping || !p.threads.length ||
        p.threads.some(cpus => cpuList(cpus) !== housekeeping))) return 'host effective CPU sets or process affinities differ from #796';
}

export function effectiveHostCpus(cgroup: string, readFile = read) {
  for (let path = cgroup; ; path = posix.dirname(path)) {
    try {
      const effective = parseCpuList(readFile(posix.join('/sys/fs/cgroup', path, 'cpuset.cpus.effective')).trim());
      return { effective, effectiveCgroup: path };
    } catch (error) {
      if (path === '/' || (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

export function readHostPlacement(launcher: number) {
  const host = hostPlacement();
  const processes = [launcher, process.pid].map(pid => {
    const cgroup = unifiedCgroup(read(`/proc/${pid}/cgroup`));
    const effective = effectiveHostCpus(cgroup);
    const threads = readdirSync(`/proc/${pid}/task`).flatMap(tid => {
      try { return [{ tid: Number(tid), cpus: allowedCpus(read(`/proc/${pid}/task/${tid}/status`)) }]; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw error;
      }
    });
    return { pid, cgroup, ...effective, threads };
  });
  const problem = housekeepingProblem(host, processes.map(p => ({ ...p, threads: p.threads.map(t => t.cpus) })));
  return { host, processes, problem };
}

export function verifyStackContainer(name: string, role: Placement['role'], save: (entry: Placement) => void,
  expected = sets796[role]) {
  const budget = commandBudget();
  verifyContainer(name, role, save, (...args) => {
    const result = spawnSync('docker', args, {
      encoding: 'utf8', timeout: Math.max(1, Math.ceil(budget.deadline - budget.now())), killSignal: 'SIGKILL',
    });
    if (result.status !== 0) throw new Error('Docker placement inspect failed');
    return result.stdout;
  }, undefined, expected);
}

type ContainerIdentity = { id: string; pid: number; start: number; cgroup: string };
type ArmPlacement = Placement & ({ identity: ContainerIdentity; problem?: undefined } | { identity?: undefined; problem: string });

function readLivePlacement(entry: Placement, id: string, pid: number, pinned: ContainerIdentity | undefined, readFile: typeof read): ArmPlacement {
  try {
    const stat = () => parseProcessStat(readFile(`/proc/${pid}/stat`));
    const before = stat();
    const cgroup = entry.cgroup = unifiedCgroup(readFile(`/proc/${pid}/cgroup`));
    if (cgroup !== `/${measurementSlice}/docker-${id}.scope` || (pinned && cgroup !== pinned.cgroup))
      throw new Error('container cgroup changed or is outside the measurement slice');
    const sysfs = `/sys/fs/cgroup${cgroup}`;
    const configured = parseCpuList(readFile(`${sysfs}/cpuset.cpus`).trim());
    entry.effective = parseCpuList(readFile(`${sysfs}/cpuset.cpus.effective`).trim());
    entry.process = allowedCpus(readFile(`/proc/${pid}/status`));
    const after = stat();
    if (before.pid !== pid || after.pid !== pid || before.start !== after.start || (pinned && after.start !== pinned.start))
      throw new Error('container process identity changed');
    const problem = placementProblem(entry);
    if (problem) throw new Error(problem);
    if (cpuList(configured) !== cpuList(entry.expected)) throw new Error('live container cpuset differs from #796');
    return { ...entry, problem: undefined, identity: { id, pid, start: after.start, cgroup } };
  } catch (error) {
    const problem = error instanceof Error ? error.message : 'container cpuset readback unavailable';
    return { ...entry, problem };
  }
}

export function inspectArmPlacement(name: string, role: Placement['role'], raw: string, readFile = read): ArmPlacement {
  const entry: Placement = { name, role, expected: sets796[role] };
  const [pid, configured, parent, id] = JSON.parse(raw);
  if (!Number.isSafeInteger(pid) || pid <= 0 || typeof id !== 'string' ||
      !/^[a-f0-9]{64}$/.test(id) || !id.startsWith(name))
    return { ...entry, problem: 'container is not running or its Docker ID does not match' };
  entry.configured = parseCpuList(configured);
  entry.parent = parent;
  return readLivePlacement(entry, id, pid, undefined, readFile);
}

export function readPinnedArmPlacement(entries: readonly ArmPlacement[], budget: CommandBudget, readFile = read) {
  return entries.map(entry => {
    checkBudget(budget, 'container CPU placement');
    if (!entry.identity) return entry;
    const { identity, ...placement } = entry;
    return readLivePlacement(placement, identity.id, identity.pid, identity, readFile);
  });
}

export async function readArmPlacement(stacks: readonly HostStack[], budget: CommandBudget) {
  const containers = stacks.flatMap(({ app, db, refillClient }) => [
    { name: app, role: 'server' }, { name: db, role: 'server' }, ...(refillClient ? [{ name: refillClient, role: 'client' }] : []),
  ] as { name: string; role: Placement['role'] }[]);
  if (!containers.length) return [];
  const raw = await boundedExec('docker', ['inspect', '--format', inspectFormat, ...containers.map(c => c.name)], budget);
  const rows = raw.split('\n');
  if (rows.length !== containers.length) throw new Error('INVALID placement: incomplete Docker inspect');
  const entries = containers.map(({ name, role }, index) => {
    checkBudget(budget, 'container CPU placement');
    return inspectArmPlacement(name, role, rows[index]);
  });
  checkBudget(budget, 'container CPU placement');
  return entries;
}
