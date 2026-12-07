import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allowedCpus, cpuList, parseCpuList, parseCpuSets } from './harness-core/cpusets.ts';
import { cpus796, measuredCpus, measurementSlice, sets796 } from './harness-core/frequency-layout.ts';

const defaultSets = 'server=1-4,9-12;client=5-6,13-14;housekeeping=0,7,8,15';
const sameCpus = (actual: unknown, expected: number[]) =>
  Array.isArray(actual) && cpuList(actual) === cpuList(expected);

export function diagnosticPlacement(cpuSets?: string, legacy = false) {
  const {server,client,housekeeping} = parseCpuSets(cpuSets ?? defaultSets,cpus796.length);
  if (!sameCpus(housekeeping,sets796.housekeeping) || !sameCpus([...server,...client].sort((a,b) => a-b),measuredCpus) ||
      [server,client].some(set => set.some(cpu => !set.includes((cpu+8)%16)))) {
    throw new Error('Diagnostic CPU sets must partition all #796 measurement CPUs by whole SMT cores and preserve housekeeping');
  }
  return {mode:legacy ? 'legacy' : 'isolated',parent:legacy ? null : measurementSlice,
    app:legacy ? sets796.housekeeping : server,db:legacy ? sets796.housekeeping : server,
    generator:legacy ? sets796.housekeeping : client,housekeeping:sets796.housekeeping};
}

export type PlacementPlan = ReturnType<typeof diagnosticPlacement>;

export function diagnosticContainerOptions(plan: PlacementPlan | undefined, role: 'app'|'db'|'generator'):
  {cpuset?:string;cgroup_parent?:string} {
  if (!plan) return {};
  return {cpuset:cpuList(plan[role]),...(plan.parent ? {cgroup_parent:plan.parent} : {})};
}

export class PlacementError extends Error {}

export function placementProblems(plan: PlacementPlan, host: Awaited<ReturnType<typeof hostPlacement>> | Missing,
  containers: Partial<Record<'app'|'db'|'generator',Awaited<ReturnType<typeof containerPlacement>> | Missing>>) {
  const problems: string[] = [];
  if (!('values' in host) || !sameCpus(host.values.harnessAllowedCpus,plan.housekeeping) ||
      !sameCpus(host.values.onlineCpus,cpus796)) problems.push('Harness affinity or online CPU set differs from #796');
  for (const [role,row] of Object.entries(containers) as ['app'|'db'|'generator',Awaited<ReturnType<typeof containerPlacement>> | Missing][]) {
    if (!('values' in row)) {
      problems.push(`${role}: placement unavailable`);
      continue;
    }
    for (const field of ['cpuset.cpus.effective','Cpus_allowed_list'] as const) {
      if (!sameCpus(row.values[field],plan[role])) problems.push(`${role}: unexpected ${field}`);
    }
    if (plan.parent && (typeof row.cgroup !== 'string' || !row.cgroup.split('/').includes(plan.parent))) {
      problems.push(`${role}: not under ${plan.parent}`);
    }
  }
  return problems;
}

export type DockerPlacement = {id:string;pid:number;cpusetCpus:string;nanoCpus:number;memoryBytes:number};
type Missing = {status:'not available';reason:string};
export const missingPlacement = (reason: string): Missing => ({status:'not available',reason});

export function parseCpuset(text: string) {
  return text.trim() ? parseCpuList(text.trim()) : [];
}

function positiveInteger(text: string) {
  const value = Number(text.trim());
  if (!/^\d+$/.test(text.trim()) || !Number.isSafeInteger(value) || value <= 0) throw new Error('Invalid positive integer');
  return value;
}

export function parseCpuMax(text: string) {
  const [quota,period,...extra] = text.trim().split(/\s+/);
  if (!period || extra.length) throw new Error('Expected quota and period');
  return {quotaUs:quota === 'max' ? quota : positiveInteger(quota),periodUs:positiveInteger(period)};
}

export function parseAllowedList(status: string, field: 'Cpus_allowed_list' | 'Mems_allowed_list') {
  if (field === 'Cpus_allowed_list') return allowedCpus(status);
  const row = /^Mems_allowed_list:[ \t]*(.+)$/m.exec(status);
  if (!row) throw new Error('Mems_allowed_list not found');
  return parseCpuList(row[1]);
}

type Read = (path: string) => Promise<string>;
const readHost: Read = path => readFile(path,'utf8');

async function readValue<T>(read: Read, path: string, parse: (text:string) => T) {
  try { return parse(await read(path)); }
  catch (error) {
    const {code} = error as NodeJS.ErrnoException;
    return missingPlacement(code ? `${path}: ${code}` : `${path}: ${(error as Error).message}`);
  }
}

export async function hostPlacement(read = readHost) {
  const at = Date.now();
  const [harnessAllowedCpus,onlineCpus] = await Promise.all([
    readValue(read,'/proc/self/status',status => parseAllowedList(status,'Cpus_allowed_list')),
    readValue(read,'/sys/devices/system/cpu/online',parseCpuList),
  ]);
  return {at,values:{harnessAllowedCpus,onlineCpus}};
}

export async function verifyHostTopology(read = readHost) {
  const mismatches = await Promise.all(cpus796.map(async cpu => {
    const siblings = [cpu%8,cpu%8+8];
    const path = `/sys/devices/system/cpu/cpu${cpu}/topology/thread_siblings_list`;
    const actual = await readValue(read,path,parseCpuList);
    return sameCpus(actual,siblings) ? [] : [cpu];
  }));
  if (mismatches.flat().length) throw new PlacementError(`Unexpected or unreadable SMT siblings on CPUs ${mismatches.flat().join(',')}`);
}

export async function containerPlacement(
  placement: DockerPlacement | Missing, cgroup: string | Missing, read = readHost,
) {
  const at = Date.now();
  const cgroupValue = <T>(field: string, parse: (text:string) => T) => typeof cgroup === 'string'
    ? readValue(read,join(cgroup,field),parse) : Promise.resolve(cgroup);
  const statusPath = 'pid' in placement ? `/proc/${placement.pid}/status` : '/proc/<init pid>/status';
  const status = typeof cgroup === 'string' ? await readValue(read,statusPath,String) : cgroup;
  const allowed = (field: 'Cpus_allowed_list' | 'Mems_allowed_list') => typeof status === 'string'
    ? readValue(async () => status,`${statusPath} (${field})`,raw => parseAllowedList(raw,field)) : status;
  const [effectiveCpus,effectiveMems,configuredCpus,cpuMax,cpuWeight,allowedCpus,allowedMems] = await Promise.all([
    cgroupValue('cpuset.cpus.effective',parseCpuset),cgroupValue('cpuset.mems.effective',parseCpuset),
    cgroupValue('cpuset.cpus',parseCpuset),cgroupValue('cpu.max',parseCpuMax),cgroupValue('cpu.weight',positiveInteger),
    allowed('Cpus_allowed_list'),allowed('Mems_allowed_list'),
  ]);
  const docker = 'pid' in placement
    ? {cpusetCpus:placement.cpusetCpus,nanoCpus:placement.nanoCpus,memoryBytes:placement.memoryBytes} : placement;
  return {at,cgroup,container:'pid' in placement ? {id:placement.id,pid:placement.pid} : placement,values:{docker,'cpuset.cpus.effective':effectiveCpus,'cpuset.mems.effective':effectiveMems,
    'cpuset.cpus':configuredCpus,'cpu.max':cpuMax,'cpu.weight':cpuWeight,Cpus_allowed_list:allowedCpus,Mems_allowed_list:allowedMems}};
}

function known(value: unknown) {
  return value !== undefined && !(typeof value === 'object' && value !== null && 'status' in value && value.status === 'not available');
}

export function changedDuringCell(start: Record<string,unknown>, end: Record<string,unknown>) {
  return Object.entries(start).some(([field,value]) =>
    known(value) && known(end[field]) && JSON.stringify(value) !== JSON.stringify(end[field]));
}

export function comparePlacement<T extends {values:Record<string,unknown>}>(start: T | Missing, end: T | Missing) {
  return {start,end,changedDuringCell:'values' in start && 'values' in end && changedDuringCell(start.values,end.values)};
}
