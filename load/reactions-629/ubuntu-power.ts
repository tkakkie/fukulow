import { readFileSync, readdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { groupBy, type HostRecord } from '../harness-core/host-record.ts';
import { hostRequirements } from '../slice5/ubuntu-host.ts';

type PowerSettings = Pick<HostRecord, 'logicalCpus' | 'governors' | 'boost' | 'policyBoost' | 'ac' | 'platformProfile'>;

const read = (path: string) => { try { return readFileSync(path, 'utf8').trim(); } catch { return null; } };
const list = (dir: string) => { try { return readdirSync(dir); } catch { return null; } };

export function linuxPowerSettings(sysfs = '/sys', logicalCpus = cpus().length): PowerSettings {
  const cpuRoot = join(sysfs, 'devices/system/cpu');
  const perCpu = (file: string) => groupBy(Array.from({ length: logicalCpus }, (_, cpu) =>
    read(join(cpuRoot, `cpu${cpu}/cpufreq`, file))));
  const supplies = join(sysfs, 'class/power_supply');
  return {
    logicalCpus,
    governors: perCpu('scaling_governor'),
    boost: read(join(cpuRoot, 'cpufreq/boost')),
    // amd-pstate per-policy boost can be off while the global flag is on.
    policyBoost: perCpu('boost'),
    ac: list(supplies)?.filter(s => read(join(supplies, s, 'type')) === 'Mains')
      .map(s => ({ supply: s, online: read(join(supplies, s, 'online')) === '1' })) ?? null,
    platformProfile: read(join(sysfs, 'firmware/acpi/platform_profile')),
  };
}

export function linuxPowerViolations(r: PowerSettings): string[] {
  const v: string[] = [];
  const everyCpu = (cpus: number[] = []) => cpus.length === r.logicalCpus && cpus.every((cpu, i) => cpu === i);
  if (r.logicalCpus < 1 || !everyCpu(r.governors?.performance))
    v.push(`CPU governor is not performance on every CPU: ${JSON.stringify(r.governors ?? 'unreadable')}`);
  if (!r.ac?.some(s => s.online)) v.push('not on AC power');
  const { boost, policyBoost, platformProfile } = hostRequirements;
  if (r.boost !== boost) v.push(`boost is ${r.boost ?? 'unreadable'}, required ${boost}`);
  if (!everyCpu(r.policyBoost?.[policyBoost]))
    v.push(`per-CPU boost is not ${policyBoost} on every CPU: ${JSON.stringify(r.policyBoost ?? 'unreadable')}`);
  if (r.platformProfile !== platformProfile)
    v.push(`platform profile is ${r.platformProfile ?? 'unreadable'}, required ${platformProfile}`);
  return v;
}
