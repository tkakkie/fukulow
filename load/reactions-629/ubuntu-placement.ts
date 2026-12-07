import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { posix } from 'node:path';
import { allowedCpus, cpuList, parseCpuList } from '../harness-core/cpusets.ts';
import { measuredCpus, sets796 } from '../harness-core/frequency-layout.ts';
import { hostPlacement } from '../slice5/ubuntu-host.ts';
import { verifyContainer, type Placement } from '../slice5/ubuntu-placement.ts';
import { boundedExec, checkBudget, commandBudget, type CommandBudget } from './bounded-exec.ts';
import type { HostStack } from './host-profile.ts';
import { unifiedCgroup } from './linux-process-cpu.ts';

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

export function verifyStackContainer(name: string, role: Placement['role'], save: (entry: Placement) => void) {
  const budget = commandBudget();
  verifyContainer(name, role, save, (...args) => {
    const result = spawnSync('docker', args, {
      encoding: 'utf8', timeout: Math.max(1, Math.ceil(budget.deadline - budget.now())), killSignal: 'SIGKILL',
    });
    if (result.status !== 0) throw new Error('Docker placement inspect failed');
    return result.stdout;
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
  const entries: Placement[] = [];
  for (const [index, { name, role }] of containers.entries()) {
    checkBudget(budget, 'container CPU placement');
    try { verifyContainer(name, role, entry => entries.push(entry), () => rows[index]); }
    catch (error) {
      // verifyContainer records failed readbacks before throwing.
      if (!entries[index]?.problem) throw error;
    }
  }
  checkBudget(budget, 'container CPU placement');
  return entries;
}
