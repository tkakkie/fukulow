import { mkdirSync, readFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { localSocketPath } from './reactions-629/ubuntu-docker.ts';
import { claimHost } from './reactions-629/host-lock.ts';
import { thermalSample } from './harness-core/thermal.ts';
import { sets796 } from './harness-core/frequency-layout.ts';
import { checked, type Executor } from './dms-formal-exec.ts';
import { ubuntuHttpsPort } from './dms-formal-network.ts';
import type { LocalLimits } from './dms-formal-local.ts';
import { UbuntuPreflightError } from './dms-formal-placement.ts';

export type HostCommand = (program: string, args: string[]) => Promise<string>;
type DockerInfo = {
  MemTotal?: number; CgroupDriver?: string; CgroupVersion?: string; OperatingSystem?: string; OSType?: string;
  Architecture?: string; SecurityOptions?: string[]; Warnings?: string[];
};

export const dockerHostOverride = (env: NodeJS.ProcessEnv = process.env) =>
  env.DOCKER_HOST && !env.DOCKER_CONTEXT ? env.DOCKER_HOST : undefined;

export async function nativeDockerEndpoint(command: HostCommand, env: NodeJS.ProcessEnv = process.env) {
  const endpoint = dockerHostOverride(env) ??
    await command('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}']);
  localSocketPath(endpoint);
}

export function requireNativeDocker(info: DockerInfo) {
  if (info.OSType !== 'linux' || !/^Ubuntu\b/.test(info.OperatingSystem ?? '') || info.Architecture !== 'x86_64' ||
      info.CgroupVersion !== '2' || info.CgroupDriver !== 'systemd' || !Array.isArray(info.SecurityOptions) ||
      info.SecurityOptions.some(option => /rootless|userns/i.test(option)) ||
      info.Warnings?.some(warning => /No (memory|cpu|cpuset)|No swap limit/i.test(warning))) {
    throw new Error('Local Ubuntu requires native rootful Ubuntu Docker Engine on x86_64 with systemd cgroup v2 resource enforcement');
  }
}

export function requireUbuntuLimits(info: DockerInfo, limits: LocalLimits, generators: number) {
  const server = limits.appCpu + limits.dbCpu, client = generators * limits.generatorCpu;
  // Docker validates each --cpus against its own affinity. The kernel schedules
  // the accepted quotas in the separate measured cpusets.
  const daemon = sets796.housekeeping.length;
  const quotas = { app: limits.appCpu, db: limits.dbCpu, ...(generators ? { generator: limits.generatorCpu } : {}) };
  for (const [role, limit] of Object.entries(quotas)) {
    if (!Number.isFinite(limit) || limit <= 0) throw new UbuntuPreflightError(`Invalid ${role} CPU cap`);
    if (limit > daemon) throw new UbuntuPreflightError(`Docker would refuse the ${role} CPU cap of ${limit} on #796 (per-container maximum ${daemon})`);
  }
  if (server > sets796.server.length)
    throw new UbuntuPreflightError(`App and DB CPU caps total ${server}, exceeding the ${sets796.server.length} #796 server CPUs shared with Caddy`);
  if (client > sets796.client.length)
    throw new UbuntuPreflightError(`Generator CPU caps total ${client} (${generators} × ${limits.generatorCpu}), exceeding the ${sets796.client.length} #796 client CPUs`);
  const memory = [limits.appMemory, limits.dbMemory, ...Array<string>(generators).fill(limits.generatorMemory)]
    .reduce((total, limit) => {
      if (!/^[1-9]\d*[mg]$/.test(limit)) throw new UbuntuPreflightError('Invalid Docker memory limit');
      return total + Number(limit.slice(0, -1)) * (limit.endsWith('g') ? 1024 ** 3 : 1024 ** 2);
    }, 0);
  if (!Number.isSafeInteger(info.MemTotal) || !Number.isSafeInteger(memory) || memory >= info.MemTotal!)
    throw new UbuntuPreflightError('Configured memory caps leave no headroom within native Docker memory');
  return { daemonCpuLimit: daemon, serverCpuQuota: server, clientCpuQuota: client, generators, memoryBytes: memory };
}

export async function ubuntuWorkerFacts(command: HostCommand, sampleThermal = thermalSample) {
  if (await command('docker', ['ps', '-aq'])) throw new Error('Ubuntu requires an empty Docker container list');
  if (await command('ss', ['-H', '-ltn', `sport = :${ubuntuHttpsPort}`])) throw new Error(`Caddy port ${ubuntuHttpsPort} is in use`);
  const [nofile, nrOpen, somaxconn, ephemeralPorts] = (await command('sh', ['-c',
    'ulimit -Hn && cat /proc/sys/fs/nr_open /proc/sys/net/core/somaxconn /proc/sys/net/ipv4/ip_local_port_range'])).split('\n');
  if ((nofile !== 'unlimited' && (!/^\d+$/.test(nofile ?? '') || Number(nofile) < 65536)) ||
      !/^\d+$/.test(nrOpen ?? '') || Number(nrOpen) < 65536 || !/^[1-9]\d*$/.test(somaxconn ?? '')) {
    throw new Error('Ubuntu nofile or TCP limits are unavailable or insufficient');
  }
  const range = ephemeralPorts?.trim().split(/\s+/).map(Number);
  if (range?.length !== 2 || !range.every(port => Number.isInteger(port) && port > 0 && port <= 65535) || range[0]! >= range[1]!) {
    throw new Error('Ubuntu ephemeral port range is unreadable');
  }
  if (ubuntuHttpsPort >= range[0]! && ubuntuHttpsPort <= range[1]!) throw new Error('Caddy port overlaps the Ubuntu host ephemeral port range');
  return { nofile, nrOpen, somaxconn, ephemeralPorts: range, thermal: sampleThermal(new Date()) };
}

export async function claimUbuntuHost(exec: Executor, checkout: string, id: string, signal?: AbortSignal,
  env: NodeJS.ProcessEnv = process.env, claim = claimHost, mkdir = mkdirSync) {
  const command: HostCommand = (program, args) => checked(exec, { program, args, timeout: 120_000, signal });
  await nativeDockerEndpoint(command, env);
  const common = await command('git', ['-C', checkout, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (!isAbsolute(common)) throw new Error('Could not locate the shared runs directory');
  const runs = join(dirname(common), 'runs'), marker = join(runs, 'HOST-BUSY');
  if (env.FUKULOW_HOST_BUSY && env.FUKULOW_HOST_BUSY !== marker) {
    try { readFileSync(env.FUKULOW_HOST_BUSY); throw new Error('runs/HOST-BUSY exists'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  }
  mkdir(runs, { recursive: true });
  return claim(marker, id);
}
