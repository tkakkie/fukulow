import { cpuList } from '../harness-core/cpusets.ts';
import { containerCpuArgs } from '../harness-core/frequency-container-args.ts';

export const serviceCpus = { app: [2, 4, 10], migrate: [2, 4, 10], caddy: [2, 4, 10], db: [6, 12, 14] };
export type Service = keyof typeof serviceCpus;
export const services = Object.keys(serviceCpus) as Service[];
export const cgroupParent = containerCpuArgs('server')[1];

type CpuConfig = { cpuset?: string; cgroup_parent?: string; cpus?: unknown; cpu_quota?: unknown;
  cpu_period?: unknown; deploy?: { resources?: { limits?: { cpus?: unknown }; reservations?: { cpus?: unknown } } } };

export function checkComposePlacement(config: Record<string, CpuConfig>) {
  for (const [name, entry] of Object.entries(config)) {
    if (entry.cpus !== undefined || entry.cpu_quota !== undefined || entry.cpu_period !== undefined ||
        entry.deploy?.resources?.limits?.cpus !== undefined || entry.deploy?.resources?.reservations?.cpus !== undefined) {
      throw new Error(`Unexpected CPU quota or reservation on ${name}`);
    }
  }
  for (const service of services) {
    const entry = config[service];
    if (entry?.cgroup_parent !== cgroupParent || entry.cpuset !== cpuList(serviceCpus[service])) {
      throw new Error(`Unexpected #796 placement on ${service}`);
    }
  }
}

export function checkLiveQuota(nanoCpus: number, quota: number, cpuMax: string) {
  if (nanoCpus !== 0 || quota > 0 || !/^max [1-9]\d*$/.test(cpuMax.trim())) throw new Error('Live cgroup has a CPU quota');
}
