import { statSync } from 'node:fs';
import { loadavg } from 'node:os';
import { isAbsolute } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { HostRecord } from '../harness-core/host-record.ts';
import { thermalSample } from '../harness-core/thermal.ts';
import { ubuntuHostProblems } from '../slice5/ubuntu-host.ts';
import { boundedExec, checkBudget, type CommandBudget } from './bounded-exec.ts';
import { config } from './config.ts';
import type { HostSample, HostStack } from './host-profile.ts';
import { processCpu, readProcesses, type ProcessSnapshot } from './linux-process-cpu.ts';
import { readArmPlacement, readHostPlacement } from './ubuntu-placement.ts';

const limits = config.replay.ubuntu;
const recordUrl = new URL('../harness-core/host-record.ts', import.meta.url).href;
const dockerInfoFormat = '{"NCPU":{{.NCPU}},"MemTotal":{{.MemTotal}},"OperatingSystem":{{json .OperatingSystem}},' +
  '"Architecture":{{json .Architecture}},"driver":{{json .CgroupDriver}},"version":{{json .CgroupVersion}},"security":{{json .SecurityOptions}}}';

type DockerInfo = { NCPU: number; MemTotal: number; OperatingSystem: string; Architecture: string; driver: string; version: string; security: string[] };
const readDockerInfo = async (budget: CommandBudget): Promise<DockerInfo> =>
  JSON.parse(await boundedExec('docker', ['info', '--format', dockerInfoFormat], budget));

export function dockerPinnedUbuntu(initial: DockerInfo, current: DockerInfo) {
  return [initial, current].every(info => Number.isSafeInteger(info.NCPU) && info.NCPU > 0 &&
    Number.isSafeInteger(info.MemTotal) && info.MemTotal > 0 &&
    /^Ubuntu\b/.test(info.OperatingSystem) && info.Architecture === 'x86_64' &&
    info.driver === 'systemd' && info.version === '2' &&
    Array.isArray(info.security) && !info.security.some(option => option.includes('rootless') || option.includes('userns'))) &&
    initial.NCPU === current.NCPU && initial.MemTotal === current.MemTotal;
}

export function localSocketPath(endpoint: string) {
  const path = endpoint.startsWith('unix://') ? endpoint.slice('unix://'.length) : '';
  if (!isAbsolute(path)) throw new Error('Ubuntu requires a local Unix Docker socket');
  return path;
}

async function localDocker(budget: CommandBudget) {
  const endpoint = process.env.DOCKER_HOST && !process.env.DOCKER_CONTEXT ? process.env.DOCKER_HOST :
    await boundedExec('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], budget);
  if (!statSync(localSocketPath(endpoint)).isSocket()) throw new Error('Ubuntu requires a local Unix Docker socket');
  return endpoint;
}

export function containerDifferences(known: readonly string[], running: readonly string[]) {
  return { foreignContainers: running.filter(id => !known.some(prefix => id.startsWith(prefix))),
    missingContainers: known.filter(prefix => !running.some(id => id.startsWith(prefix))) };
}

export function judgeQuietUbuntu(sample: Pick<HostSample, 'loadPerCpu' | 'maxForeignProcessCpu' |
  'totalForeignCpu' | 'dockerPinned' | 'foreignContainers' | 'missingContainers'> & { hostProblems: string[] }) {
  const within = (value: number, limit: number) => Number.isFinite(value) && value >= 0 && value <= limit;
  return within(sample.loadPerCpu, limits.maxLoadPerCpu) && within(sample.maxForeignProcessCpu, limits.maxForeignProcessCpu) &&
    within(sample.totalForeignCpu, limits.maxTotalForeignCpu) && sample.dockerPinned &&
    !sample.foreignContainers.length && !sample.missingContainers.length && !sample.hostProblems.length;
}

type HostChecks = Omit<HostSample, 'at' | 'quiet' | 'maxForeignProcessCpu' | 'totalForeignCpu' | 'busiestForeignProcesses'> & {
  hostProblems: string[];
};
type CpuWindow = { kind: 'quiet' } | { kind: 'block'; startedAt: number; leadInMs: number };

const scanTime = ({ at, monoMs, scanEndMs }: ProcessSnapshot) => ({ at, monoMs, scanEndMs });

export function ubuntuSampler<T extends HostChecks>(hz: number, ownPids: readonly number[],
  observe: (at: number, budget: CommandBudget) => Promise<{ state: T; cgroups: string[] }>,
  io = { scan: readProcesses, delay: (ms: number, signal?: AbortSignal) => delay(ms, undefined, { signal }) }) {
  let baseline: { sample: HostSample; scan: ProcessSnapshot } | undefined;

  const finish = async (budget: CommandBudget, before: ProcessSnapshot, after: ProcessSnapshot, window: CpuWindow) => {
    const roots = new Map(ownPids.map(pid => {
      const row = before.rows.get(pid);
      if (!row || after.rows.get(pid)?.start !== row.start)
        throw new Error('Could not verify launcher and runner process identities during host capture');
      return [pid, row.start] as const;
    }));
    const at = after.at;
    const { state, cgroups } = await observe(at, budget);
    const { foreign, ...cpuEvidence } = processCpu(before, after, hz, roots, cgroups);
    const sample = { ...state, at,
      maxForeignProcessCpu: foreign[0]?.cpu ?? 0, totalForeignCpu: foreign.reduce((sum, row) => sum + row.cpu, 0),
      busiestForeignProcesses: foreign.slice(0, 5),
      processCpu: { ...cpuEvidence, ...window, clockTicksPerSecond: hz, from: scanTime(before), to: scanTime(after) },
    };
    checkBudget(budget, 'Ubuntu host capture');
    return { ...sample, quiet: judgeQuietUbuntu(sample) };
  };

  return {
    name: 'Ubuntu' as const,
    async capture(budget: CommandBudget) {
      baseline = undefined;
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
      if (sample.quiet) baseline = { sample, scan: after };
      return sample;
    },
    async captureEnd(budget: CommandBudget, accepted: HostSample | undefined, startedAt: number) {
      const saved = baseline;
      baseline = undefined;
      if (!saved || saved.sample !== accepted)
        throw new Error('INVALID Ubuntu CPU interval: missing accepted quiet baseline');
      if (!Number.isFinite(startedAt) || startedAt < saved.scan.scanEndMs || startedAt > budget.now())
        throw new Error('INVALID Ubuntu CPU interval: timed block start is outside the scan interval');
      const after = io.scan(hz, budget);
      return finish(budget, saved.scan, after, {
        kind: 'block', startedAt, leadInMs: startedAt - saved.scan.monoMs,
      });
    },
  };
}

export async function ubuntuStability(stacks: readonly HostStack[], initialBudget: CommandBudget, verifyClaim: () => unknown) {
  const launcher = process.ppid;
  const endpoint = await localDocker(initialBudget);
  const [initial, rate, os] = await Promise.all([
    readDockerInfo(initialBudget), boundedExec('getconf', ['CLK_TCK'], initialBudget),
    boundedExec('cat', ['/etc/os-release'], initialBudget),
  ]);
  if (process.arch !== 'x64' || !/^ID=(?:"ubuntu"|ubuntu)$/m.test(os))
    throw new Error('The Linux replay profile requires the #796 x86-64 Ubuntu host');
  const hz = Number(rate);
  if (!Number.isSafeInteger(hz) || hz <= 0) throw new Error('Could not read Linux clock ticks per second');
  const known = stacks.flatMap(stack => [stack.app, stack.db, ...(stack.refillClient ? [stack.refillClient] : [])]);
  if (!known.every(id => /^[a-f0-9]{12,64}$/.test(id)) || new Set(known).size !== known.length)
    throw new Error('INVALID placement: missing or duplicate arm container IDs');

  return ubuntuSampler(hz, [launcher, process.pid], async (at, budget) => {
    verifyClaim();
    const load = loadavg();
    const thermal = thermalSample(new Date(at));
    const hostPlacement = readHostPlacement(launcher);
    if (hostPlacement.problem) throw new Error(`INVALID placement: ${JSON.stringify(hostPlacement)}`);
    const currentEndpoint = await localDocker(budget);
    if (currentEndpoint !== endpoint) throw new Error('Ubuntu Docker socket changed during the replay point');
    const placement = readArmPlacement(stacks, budget);
    const daemon = readDockerInfo(budget);
    const running = boundedExec('docker', ['ps', '--no-trunc', '--format', '{{.ID}}'], budget);
    // Bound the entire host-record process group, including its systemctl and snap children.
    const record = boundedExec(process.execPath, ['--input-type=module', '-e',
      `import { hostRecord } from ${JSON.stringify(recordUrl)}; console.log(JSON.stringify(hostRecord(process.cwd(), () => null)));`], budget);
    const [entries, dockerInfo, runningIds, hostJson] = await Promise.all([
      placement, daemon, running, record,
    ]);
    verifyClaim();
    if (entries.some(entry => entry.problem)) throw new Error(`INVALID placement: ${JSON.stringify(entries)}`);
    const hostRecord: HostRecord = JSON.parse(hostJson);
    const hostCpus = hostRecord.logicalCpus;
    const hostProblems = ubuntuHostProblems(hostRecord);
    const state = { load, hostCpus, loadPerCpu: load[0] / hostCpus, thermal,
      dockerInfo, initialDockerInfo: initial, dockerEndpoint: endpoint, dockerPinned: dockerPinnedUbuntu(initial, dockerInfo),
      ...containerDifferences(known, runningIds.split('\n').filter(Boolean)),
      hostRecord, hostProblems, placement: { host: hostPlacement, containers: entries },
    };
    return { state, cgroups: entries.map(entry => entry.cgroup!) };
  });
}
