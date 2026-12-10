import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statfsSync } from 'node:fs';
import { userInfo } from 'node:os';
import { allowedCpus, cpuList, parseCpuList } from '../harness-core/cpusets.ts';
import { cpus796, measuredCpus, measurementSlice, sets796 } from '../harness-core/frequency-layout.ts';
import { hostRecord, linuxViolations, requirementViolations, type HostRecord } from '../harness-core/host-record.ts';
import { tctl, thermalSample, validCounters, validKHz } from '../harness-core/thermal.ts';
import { command, docker } from './stack.ts';
import type { LauncherArtifacts } from './ubuntu-options.ts';

export const hostRequirements = { boost: '0', policyBoost: '0', platformProfile: 'performance' };

export function bootSnapshot(cwd?: string) {
  const check = spawnSync(process.execPath, ['load/harness-core/boot-796.ts', 'check', '--measurement-user', userInfo().username],
    { cwd, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' });
  return { bootId: readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(),
    check: { exit: check.status, stdout: check.stdout ?? '', stderr: check.stderr ?? '' } };
}

export function bootProblems(before: ReturnType<typeof bootSnapshot>, after = before) {
  const problems: string[] = [];
  if (!before.bootId || before.bootId !== after.bootId) problems.push('host boot id changed or is unreadable');
  if (before.check.exit !== 0 || after.check.exit !== 0 || JSON.stringify(before.check) !== JSON.stringify(after.check))
    problems.push('boot-796.ts check failed or changed');
  return problems;
}

export function readDockerInfo() {
  const info = docker('info', '--format', '{"version":{{json .ServerVersion}},"cpus":{{json .NCPU}},"memory":{{json .MemTotal}},"cgroupDriver":{{json .CgroupDriver}},"cgroupVersion":{{json .CgroupVersion}},"os":{{json .OperatingSystem}},"rootDir":{{json .DockerRootDir}},"security":{{json .SecurityOptions}}}');
  return JSON.parse(info) as { cgroupDriver: string; cgroupVersion: string; os: string; rootDir: string; security: string[] };
}

export function ubuntuHostProblems(record: HostRecord) {
  const problems = [...linuxViolations(record), ...requirementViolations(record, hostRequirements)];
  if (record.platform !== 'linux' || record.logicalCpus !== cpus796.length) problems.push('Host differs from the registered Ubuntu CPU count');
  if (record.powerProfile === null) problems.push('powerprofilesctl is unreadable');
  else if (record.powerProfile !== 'performance') problems.push('powerprofilesctl is not performance');
  if (JSON.stringify(record.governors?.performance) !== JSON.stringify(cpus796)) problems.push('CPU governors differ from #796');
  return problems;
}

export function localHost(output: string) {
  return hostRecord(output);
}

export function hostPlacement() {
  const coordinator = allowedCpus(readFileSync('/proc/self/status', 'utf8'));
  const path = (unit: string) => parseCpuList(readFileSync(`/sys/fs/cgroup/${unit}/cpuset.cpus.effective`, 'utf8').trim());
  const measured = path(measurementSlice);
  const housekeeping = Object.fromEntries(['init.scope', 'system.slice', 'user.slice', 'system.slice/docker.service', 'system.slice/containerd.service']
    .map(unit => [unit, path(unit)]));
  const problem = cpuList(measured) !== cpuList(measuredCpus) ||
    [coordinator, ...Object.values(housekeeping)].some(set => cpuList(set) !== cpuList(sets796.housekeeping))
    ? 'host effective CPU sets differ from #796' : undefined;
  return { coordinator, measured, housekeeping, problem };
}

export function checkBootConditions() {
  if (command('systemctl', ['is-active', 'fukulow796-host.service']) !== 'active') throw new Error('#796 boot service is not active');
  const maxFrequencyKHz = cpus796.map(cpu =>
    readFileSync(`/sys/devices/system/cpu/cpu${cpu}/cpufreq/scaling_max_freq`, 'utf8').trim());
  if (maxFrequencyKHz.some(cap => cap !== '2000000')) throw new Error('CPU caps differ from #796');
  const logs = command('journalctl', ['-b', '-u', 'fukulow796-host.service', '--no-pager', '-o', 'cat']);
  if (!logs || /-- No entries --|IRQ affinity (?:mode read|write) failed|(?:smp_affinity_list|affinity\.sh).*: (?:Invalid argument|Input\/output error|Permission denied)/i.test(logs))
    throw new Error('#796 boot service journal is unavailable or reports failed IRQ affinity');
  return { maxFrequencyKHz, journal: logs };
}

export const preflightDiskMinimum = 40 * 1024 ** 3;
export function preflightHost(info: ReturnType<typeof readDockerInfo>, output: string) {
  if (info.cgroupDriver !== 'systemd' || info.cgroupVersion !== '2' || !/^Ubuntu\b/.test(info.os) ||
    info.security.some(option => option.includes('rootless'))) throw new Error('Expected rootful Ubuntu Docker with systemd cgroup v2');
  for (const path of [output, info.rootDir]) {
    const disk = statfsSync(path);
    if (disk.bavail * disk.bsize < preflightDiskMinimum) throw new Error(`Insufficient disk headroom at ${path}`);
  }
  if (docker('ps', '-q')) throw new Error('Other containers are running');
}

export function checkRehearsalGates() {
  const sample = thermalSample(new Date());
  const temperature = tctl(sample);
  if (temperature === null || temperature > 50) throw new Error('Rehearsal requires readable Tctl at or below 50 °C');
  if (cpus796.some(cpu => !validKHz(sample.avgFreqKHz[cpu]) || !validCounters(sample.procStat?.[cpu])))
    throw new Error('Launcher thermal sampler readings are unavailable');
  const cursor = command('journalctl', ['-n', '0', '--show-cursor', '--no-pager']);
  if (!/^-- cursor: \S+\s*$/m.test(cursor)) throw new Error('Launcher journal cursor would be unreadable');
  return { tctlC: temperature, thermalReadable: true, journalCursorReadable: true };
}

export function checkLauncherPreflight(launch: LauncherArtifacts) {
  const before = JSON.parse(readFileSync(launch.hostBefore, 'utf8'));
  const check = JSON.parse(readFileSync(launch.launchCheck, 'utf8'));
  const cooldown = JSON.parse(readFileSync(launch.cooldown, 'utf8'));
  if (cooldown.launchSession !== launch.session || cooldown.maxTctlC !== 50 || cooldown.maxWaitSeconds !== 1200 || cooldown.ok !== true)
    throw new Error('Missing or mismatched launcher cooldown record');
  if (before.launchSession !== launch.session || check.launchSession !== launch.session || check.ok !== true ||
    check.maxTctlC !== 50 || typeof check.tctlC !== 'number' || check.tctlC > 50 || !existsSync(launch.thermalPath))
    throw new Error('Missing or mismatched launcher preflight artifacts');
  const problems = [...ubuntuHostProblems(before), ...ubuntuHostProblems(check.record)];
  if (problems.length) throw new Error(problems.join(', '));
}
