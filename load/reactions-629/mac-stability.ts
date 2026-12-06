import { availableParallelism, loadavg } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { command, docker, type Stack } from '../slice5/stack.ts';
import { config } from './config.ts';

const limits = config.replay.stabilization;

export function thermalIsNominal(raw: string) {
  const fields = new Set<string>();
  const assignments = /\b(Thermal_Level|Performance_Level|CPU_Speed_Limit|CPU_Scheduler_Limit)[ \t]*=([^\r\n]*)/g;
  for (const [, field, value] of raw.matchAll(assignments)) {
    const nominal = field.endsWith('_Level') ? '0' : '100';
    if (value.trim() !== nominal) return false;
    fields.add(field);
  }
  const lines = new Set(raw.split('\n').map(line => line.trim()));
  const thermal = fields.has('Thermal_Level') || lines.has('Note: No thermal warning level has been recorded');
  const performance = fields.has('Performance_Level') || lines.has('Note: No performance warning level has been recorded');
  const cpu = (fields.has('CPU_Speed_Limit') && fields.has('CPU_Scheduler_Limit')) ||
    lines.has('Note: No CPU power status has been recorded');
  return thermal && performance && cpu;
}

export function foreignProcesses(raw: string, runner: number) {
  const rows = raw.trim().split('\n').map(line => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+(?:\.\d+)?)\s+(.+)$/.exec(line);
    if (!m) throw new Error('Could not read Mac process CPU usage');
    return { pid: Number(m[1]), parent: Number(m[2]), cpu: Number(m[3]), command: m[4] };
  });
  const parents = new Map(rows.map(row => [row.pid, row.parent]));
  const own = (pid: number): boolean => {
    for (let current = pid; current > 1; current = parents.get(current) ?? 0) {
      if (current === runner) return true;
      if (parents.get(current) === current) break;
    }
    return false;
  };
  const dockerProcess = /^\/Applications\/Docker\.app\/Contents\/|^\/System\/Library\/Frameworks\/Virtualization\.framework\/.*\/com\.apple\.Virtualization\.VirtualMachine$/;
  return rows.filter(row => !own(row.pid) && !dockerProcess.test(row.command)).map(({ pid, cpu, command }) => ({
    pid, cpu, command: command.split('/').at(-1),
  })).sort((a, b) => b.cpu - a.cpu);
}

export function dockerIsPinned(info: { NCPU: number; MemTotal: number; OperatingSystem: string }) {
  const MiB = 1024 ** 2;
  return info.OperatingSystem === 'Docker Desktop' && info.NCPU === limits.dockerCpus &&
    Number.isSafeInteger(info.MemTotal) &&
    info.MemTotal >= (limits.dockerMemoryMiB - limits.dockerMemoryOverheadMiB) * MiB &&
    info.MemTotal <= limits.dockerMemoryMiB * MiB;
}

export function judgeQuietMac(sample: {
  loadPerCpu: number; thermal: string; maxForeignProcessCpu: number; totalForeignCpu: number;
  dockerPinned: boolean; foreignContainers: string[];
}) {
  return Number.isFinite(sample.loadPerCpu) && sample.loadPerCpu <= limits.maxLoadPerCpu &&
    Number.isFinite(sample.maxForeignProcessCpu) && sample.maxForeignProcessCpu <= limits.maxForeignProcessCpu &&
    Number.isFinite(sample.totalForeignCpu) && sample.totalForeignCpu <= limits.maxTotalForeignCpu &&
    thermalIsNominal(sample.thermal) && sample.dockerPinned && sample.foreignContainers.length === 0;
}

export function macStability(stacks: readonly Pick<Stack, 'app' | 'db'>[]) {
  const known = new Set(stacks.flatMap(stack => [stack.app.slice(0, 12), stack.db.slice(0, 12)]));
  const readDockerInfo = () => JSON.parse(docker('info', '--format',
    '{"NCPU":{{.NCPU}},"MemTotal":{{.MemTotal}},"OperatingSystem":{{json .OperatingSystem}}}'));
  const initial = readDockerInfo();
  const capture = () => {
    const at = Date.now();
    const dockerInfo = readDockerInfo();
    const running = docker('ps', '--no-trunc', '--format', '{{.ID}}');
    const runningIds = running ? running.split('\n').map(id => id.slice(0, 12)) : [];
    const foreignContainers = runningIds.filter(id => !known.has(id));
    const missingContainers = [...known].filter(id => !runningIds.includes(id));
    const load = loadavg();
    const hostCpus = availableParallelism();
    const foreign = foreignProcesses(command('/bin/ps', ['-axww', '-o', 'pid=,ppid=,%cpu=,comm=']), process.pid);
    const sample = { at, load, hostCpus, loadPerCpu: load[0] / hostCpus, thermal: command('/usr/bin/pmset', ['-g', 'therm']),
      dockerInfo, dockerPinned: dockerIsPinned(initial) && dockerIsPinned(dockerInfo) &&
        initial.MemTotal === dockerInfo.MemTotal, foreignContainers, missingContainers,
      maxForeignProcessCpu: foreign[0]?.cpu ?? 0, totalForeignCpu: foreign.reduce((sum, row) => sum + row.cpu, 0),
      busiestForeignProcesses: foreign.slice(0, 5) };
    return { ...sample, quiet: judgeQuietMac(sample) && missingContainers.length === 0 };
  };
  return {
    capture,
    async quietWindow() {
      const samples = [];
      for (let i = 0; i < limits.quietSamples; i++) {
        if (i) await delay(limits.quietSampleSpacingMs);
        samples.push(capture());
      }
      return samples;
    },
  };
}

export type MacStability = ReturnType<typeof macStability>;
