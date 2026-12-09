import { loadavg } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostRecord } from '../harness-core/host-record.ts';
import { thermalSample } from '../harness-core/thermal.ts';
import { ubuntuHostProblems } from '../slice5/ubuntu-host.ts';
import { boundedExec, checkBudget, type CommandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import type { HostSample, HostStack } from './host-profile.ts';
import { poolCpuIntervals, processCpu, readProcesses, type ProcessSnapshot } from './linux-process-cpu.ts';
import { containerDifferences, dockerPinnedUbuntu, readDockerBoundary, runningContainers, verifyDockerSocket } from './ubuntu-docker.ts';
import { readArmPlacement, readHostPlacement, readPinnedArmPlacement } from './ubuntu-placement.ts';
import { linuxPowerSettings, linuxPowerViolations } from './ubuntu-power.ts';

const limits = config.replay.ubuntu;
const recordUrl = new URL('../harness-core/host-record.ts', import.meta.url).href;

const within = (value: number, limit: number) => Number.isFinite(value) && value >= 0 && value <= limit;
export function quietUbuntuHost(sample: Pick<HostSample, 'loadPerCpu' | 'dockerPinned' |
  'foreignContainers' | 'missingContainers' | 'hostProblems'>) {
  return within(sample.loadPerCpu, limits.maxLoadPerCpu) && sample.dockerPinned &&
    !sample.foreignContainers.length && !sample.missingContainers.length && sample.hostProblems?.length === 0;
}

type ForeignCpu = Pick<HostSample, 'maxForeignProcessCpu' | 'totalForeignCpu'>;
function quietUbuntuCpu(sample: ForeignCpu) {
  return within(sample.maxForeignProcessCpu, limits.maxForeignProcessCpu) && within(sample.totalForeignCpu, limits.maxTotalForeignCpu);
}

export function judgeQuietUbuntu(sample: Parameters<typeof quietUbuntuHost>[0] & ForeignCpu) {
  return quietUbuntuHost(sample) && quietUbuntuCpu(sample);
}

export function poolUbuntuBlockCpu(first: HostSample, second: HostSample) {
  if (!first.splitCpu || !second.splitCpu) throw new Error('INVALID Ubuntu CPU interval: missing WebSocket half');
  const { foreign, kernel, ...interval } = poolCpuIntervals([first.splitCpu, second.splitCpu]);
  const cpu = {
    maxForeignProcessCpu: foreign[0]?.cpu ?? 0, totalForeignCpu: foreign.reduce((sum, row) => sum + row.cpu, 0),
    busiestForeignProcesses: foreign.slice(0, 5),
    totalKernelCpu: kernel.reduce((sum, row) => sum + row.cpu, 0), busiestKernelThreads: kernel.slice(0, 5),
  };
  const quiet = quietUbuntuCpu(cpu);
  return { ...interval, ...cpu, quiet };
}

type HostChecks = Omit<HostSample, 'at' | 'quiet' | 'maxForeignProcessCpu' | 'totalForeignCpu' | 'busiestForeignProcesses'> & {
  hostProblems: string[];
};
type CpuWindow = { kind: 'quiet' } | { kind: 'block'; startedAt: number; leadInMs: number };

const scanTime = ({ at, monoMs, scanEndMs }: ProcessSnapshot) => ({ at, monoMs, scanEndMs });

export function ubuntuSampler<T extends HostChecks>(hz: number, ownPids: readonly number[],
  observe: (at: number, budget: CommandBudget) => Promise<{ state: T; cgroups: string[] }>,
  io = { scan: readProcesses, delay: (ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }) }) {
  let lastQuiet: HostSample | undefined;
  let opening: ProcessSnapshot | undefined;

  const finish = async (budget: CommandBudget, before: ProcessSnapshot, after: ProcessSnapshot, window: CpuWindow, split = false) => {
    const roots = new Map(ownPids.map(pid => {
      const row = before.rows.get(pid);
      if (!row || after.rows.get(pid)?.start !== row.start)
        throw new Error('Could not verify launcher and runner process identities during host capture');
      return [pid, row.start] as const;
    }));
    const at = after.at;
    const checksStartedAt = budget.now();
    const { state, cgroups } = await observe(at, budget);
    const hostChecksMs = budget.now() - checksStartedAt;
    const { foreign, kernel, ticks, ...cpuEvidence } = processCpu(before, after, hz, roots, cgroups, split);
    const sample = { ...state, at,
      maxForeignProcessCpu: foreign[0]?.cpu ?? 0, totalForeignCpu: foreign.reduce((sum, row) => sum + row.cpu, 0),
      busiestForeignProcesses: foreign.slice(0, 5),
      totalKernelCpu: kernel.reduce((sum, row) => sum + row.cpu, 0), busiestKernelThreads: kernel.slice(0, 5), hostChecksMs,
      processCpu: { ...cpuEvidence, ...window, clockTicksPerSecond: hz, from: scanTime(before), to: scanTime(after) },
      ...(ticks && { splitCpu: ticks }),
    };
    checkBudget(budget, 'Ubuntu host capture');
    return { ...sample, quiet: judgeQuietUbuntu(sample) };
  };

  return {
    name: 'Ubuntu' as const,
    async capture(budget: CommandBudget) {
      lastQuiet = undefined;
      opening = undefined;
      const before = io.scan(hz, budget);
      const closeAt = before.scanEndMs + limits.quietProcessSampleMs;
      while (budget.now() < closeAt) {
        checkBudget(budget, '/proc CPU interval');
        await io.delay(Math.ceil(Math.min(closeAt, budget.deadline) - budget.now()), budget.signal).catch(error => {
          checkBudget(budget, '/proc CPU interval');
          throw error;
        });
      }
      const after = io.scan(hz, budget);
      const sample = await finish(budget, before, after, { kind: 'quiet' });
      if (sample.quiet) lastQuiet = sample;
      return sample;
    },
    captureStart(budget: CommandBudget, accepted: HostSample | undefined) {
      if (!lastQuiet || lastQuiet !== accepted)
        throw new Error('INVALID Ubuntu CPU interval: missing accepted quiet baseline');
      lastQuiet = undefined;
      opening = io.scan(hz, budget);
    },
    async captureEnd(budget: CommandBudget, startedAt: number, split?: boolean) {
      const before = opening;
      opening = undefined;
      if (!before) throw new Error('INVALID Ubuntu CPU interval: missing block opening scan');
      if (!Number.isFinite(startedAt) || startedAt < before.scanEndMs || startedAt > budget.now())
        throw new Error('INVALID Ubuntu CPU interval: timed block start is outside the scan interval');
      const after = io.scan(hz, budget);
      // Let the caller finish synchronous SQL guards before starting the host checks.
      await Promise.resolve();
      return finish(budget, before, after, {
        kind: 'block', startedAt, leadInMs: startedAt - before.monoMs,
      }, split);
    },
  };
}

export async function ubuntuStability(stacks: readonly HostStack[], initialBudget: CommandBudget, verifyClaim: () => unknown) {
  const [rate, os] = await Promise.all([
    boundedExec('getconf', ['CLK_TCK'], initialBudget), boundedExec('cat', ['/etc/os-release'], initialBudget),
  ]);
  if (process.arch !== 'x64' || !/^ID=(?:"ubuntu"|ubuntu)$/m.test(os))
    throw new Error('The Linux replay profile requires the #796 x86-64 Ubuntu host');
  const hz = Number(rate);
  if (!Number.isSafeInteger(hz) || hz <= 0) throw new Error('Could not read Linux clock ticks per second');
  const launcher = process.ppid;
  const { observe, capturePoint } = ubuntuHostChecks(stacks, launcher, verifyClaim);
  return { ...ubuntuSampler(hz, [launcher, process.pid], observe), capturePoint };
}

async function readHostRecord(budget: CommandBudget): Promise<HostRecord> {
  // Bound the entire host-record process group, including its systemctl and snap children.
  const record = await boundedExec(process.execPath, ['--input-type=module', '-e',
    `import { hostRecord } from ${JSON.stringify(recordUrl)}; console.log(JSON.stringify(hostRecord(process.cwd())));`], budget);
  return JSON.parse(record);
}

type DockerBoundary = Awaited<ReturnType<typeof readDockerBoundary>>;
type ArmPlacement = Awaited<ReturnType<typeof readArmPlacement>>;
type PointStart = { docker: DockerBoundary; placement: ArmPlacement };
const hostIO = { readDockerBoundary, verifyDockerSocket, runningContainers, readArmPlacement, readPinnedArmPlacement,
  readHostRecord, readHostPlacement, loadavg, linuxPowerSettings, thermalSample };

export function ubuntuHostChecks(stacks: readonly HostStack[], launcher: number, verifyClaim: () => unknown, io = hostIO) {
  const known = stacks.flatMap(stack => [stack.app, stack.db, ...(stack.refillClient ? [stack.refillClient] : [])]);
  if (!known.every(id => /^[a-f0-9]{12,64}$/.test(id)) || new Set(known).size !== known.length)
    throw new Error('INVALID placement: missing or duplicate arm container IDs');
  let start: PointStart | undefined;

  const capture = async (at: number, budget: CommandBudget, initial: PointStart,
    docker = initial.docker, boundaryPlacement?: ArmPlacement) => {
    verifyClaim();
    const load = io.loadavg();
    const power = io.linuxPowerSettings();
    const thermal = io.thermalSample(new Date(at));
    const hostPlacement = io.readHostPlacement(launcher);
    if (hostPlacement.problem) throw new Error(`INVALID placement: ${JSON.stringify(hostPlacement)}`);
    io.verifyDockerSocket(initial.docker.socket);
    const runningIds = await io.runningContainers(docker.socket.path, budget);
    io.verifyDockerSocket(initial.docker.socket);
    const entries = boundaryPlacement ?? io.readPinnedArmPlacement(initial.placement, budget);
    verifyClaim();
    const identities = entries.flatMap(entry => entry.identity ? [entry.identity] : []);
    if (identities.length !== entries.length) throw new Error(`INVALID placement: ${JSON.stringify(entries)}`);
    const hostCpus = power.logicalCpus;
    const hostProblems = linuxPowerViolations(power);
    if (hostCpus !== limits.logicalCpus) hostProblems.push('Host differs from the registered Ubuntu CPU count');
    const state = { load, hostCpus, loadPerCpu: load[0] / hostCpus, power, thermal,
      dockerInfo: docker.info, initialDockerInfo: initial.docker.info, dockerEndpoint: docker.endpoint,
      dockerPinned: dockerPinnedUbuntu(initial.docker.info, docker.info),
      ...containerDifferences(identities.map(identity => identity.id), runningIds),
      hostProblems, placement: { host: hostPlacement, containers: entries },
    };
    checkBudget(budget, 'Ubuntu host checks');
    return { state, cgroups: identities.map(identity => identity.cgroup) };
  };

  return {
    async observe(at: number, budget: CommandBudget) {
      if (!start) throw new Error('Missing Ubuntu replay point start capture');
      return capture(at, budget, start);
    },
    async capturePoint(budget: CommandBudget, where: 'start' | 'end') {
      if (where === 'end' && !start) throw new Error('Missing Ubuntu replay point start capture');
      verifyClaim();
      const docker = await io.readDockerBoundary(budget);
      if (start && docker.endpoint !== start.docker.endpoint)
        throw new Error('Ubuntu Docker socket changed during the replay point');
      const [placement, hostRecord] = await Promise.all([io.readArmPlacement(stacks, budget), io.readHostRecord(budget)]);
      const initial = start ?? { docker, placement };
      const { state } = await capture(Date.now(), budget, initial, docker, placement);
      const ids = placement.map(entry => entry.identity?.id);
      if (new Set(ids).size !== ids.length) throw new Error('INVALID placement: duplicate resolved arm IDs');
      if (start && placement.some(({ identity }, index) => {
        const pinned = start?.placement[index]?.identity;
        return !pinned || !identity || pinned.id !== identity.id || pinned.pid !== identity.pid ||
          pinned.start !== identity.start || pinned.cgroup !== identity.cgroup;
      })) throw new Error('INVALID placement: arm process identity changed during the replay point');
      const hostProblems = [...new Set([...ubuntuHostProblems(hostRecord), ...state.hostProblems])];
      const valid = state.dockerPinned && !state.foreignContainers.length && !state.missingContainers.length && !hostProblems.length;
      if (where === 'start') start = initial;
      return { ...state, hostRecord, hostProblems, valid };
    },
  };
}
