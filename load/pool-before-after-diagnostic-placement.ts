import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { allowedCpus, parseCpuList } from './harness-core/cpusets.ts';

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
