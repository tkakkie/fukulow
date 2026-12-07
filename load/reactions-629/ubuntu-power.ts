import { readFileSync, readdirSync } from 'node:fs';
import { cpus } from 'node:os';
import { join } from 'node:path';
import { groupBy, type HostRecord } from '../harness-core/host-record.ts';
import { hostRequirements } from '../slice5/ubuntu-host.ts';

function mainsPower(supplies: string) {
  const names = list(supplies);
  if (!names) return null;
  const mains: { supply: string; online: boolean }[] = [];
  for (const supply of names) {
    const type = read(join(supplies, supply, 'type'));
    if (!type) return null;
    if (type !== 'Mains') continue;
    const online = read(join(supplies, supply, 'online'));
    if (online !== '0' && online !== '1') return null;
    mains.push({ supply, online: online === '1' });
  }
  return mains;
}

type PowerSettings = Pick<HostRecord, 'logicalCpus' | 'governors' | 'boost' | 'policyBoost' | 'ac'>;

const read = (path: string) => { try { return readFileSync(path, 'utf8').trim(); } catch { return null; } };
const list = (dir: string) => { try { return readdirSync(dir); } catch { return null; } };

export function linuxPowerSettings(sysfs = '/sys', logicalCpus = cpus().length): PowerSettings {
  const cpuRoot = join(sysfs, 'devices/system/cpu');
  const perCpu = (file: string) => groupBy(Array.from({ length: logicalCpus }, (_, cpu) =>
    read(join(cpuRoot, `cpu${cpu}/cpufreq`, file))));
  return {
    logicalCpus,
    governors: perCpu('scaling_governor'),
    boost: read(join(cpuRoot, 'cpufreq/boost')),
    // amd-pstate per-policy boost can be off while the global flag is on.
    policyBoost: perCpu('boost'),
    ac: mainsPower(join(sysfs, 'class/power_supply')),
  };
}

export function linuxPowerViolations(r: PowerSettings): string[] {
  const v: string[] = [];
  const everyCpu = (cpus: number[] = []) =>
    r.logicalCpus > 0 && cpus.length === r.logicalCpus && cpus.every((cpu, i) => cpu === i);
  if (!everyCpu(r.governors?.performance))
    v.push(`CPU governor is not performance on every CPU: ${JSON.stringify(r.governors ?? 'unreadable')}`);
  if (!r.ac?.some(s => s.online)) v.push('not on AC power');
  const { boost, policyBoost } = hostRequirements;
  if (r.boost !== boost) v.push(`boost is ${r.boost ?? 'unreadable'}, required ${boost}`);
  if (!everyCpu(r.policyBoost?.[policyBoost]))
    v.push(`per-CPU boost is not ${policyBoost} on every CPU: ${JSON.stringify(r.policyBoost ?? 'unreadable')}`);
  return v;
}
