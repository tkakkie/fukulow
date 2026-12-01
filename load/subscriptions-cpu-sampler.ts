import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hrtime, threadCpuUsage } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { alignmentLimitMs, cpuRoles, intervalMs, tailMs, type BurstCpuSample, type CpuRoles } from './subscriptions-burst-cpu.ts';
import { cgroupUsageUsec } from './subscriptions-record.ts';

const monotonicMs = () => Number(hrtime.bigint()) / 1e6;
export type BurstCpuCapture = {
  samples: BurstCpuSample[];
  sampler: { threadCpuUsec: ReturnType<typeof threadCpuUsage>; elapsedMs: number } | null;
  sourceIssue?: string;
};
const unavailable = (sourceIssue: string): BurstCpuCapture => ({ samples: [], sampler: null, sourceIssue });

async function cgroupFiles(names: CpuRoles<string>): Promise<CpuRoles<string>> {
  const { stdout } = await promisify(execFile)('docker', ['inspect', '--format', '{{.Id}} {{.State.Pid}}',
    ...cpuRoles.map(role => names[role])], { timeout: 2000 });
  const files = stdout.trim().split('\n').map(line => {
    const [id, pid] = line.split(' ');
    if (!/^[a-f0-9]{64}$/.test(id) || !/^[1-9]\d*$/.test(pid)) throw new Error('container has no live Linux PID');
    const group = /^0::(\/[^\n]+)$/m.exec(readFileSync(`/proc/${pid}/cgroup`, 'utf8'))?.[1];
    if (!group || !group.split('/').some(part => part === id || part === `docker-${id}.scope`)) {
      throw new Error('container is outside the host Docker cgroup tree');
    }
    return `/sys/fs/cgroup${group}/cpu.stat`;
  });
  if (files.length !== cpuRoles.length || new Set(files).size !== cpuRoles.length) throw new Error('expected three distinct Docker cgroups');
  return { app: files[0], db: files[1], generator: files[2] };
}

export async function sampleCpuFiles(files: CpuRoles<string>, stopAt: () => number): Promise<BurstCpuCapture> {
  const samples: BurstCpuSample[] = [];
  const cpuStart = threadCpuUsage();
  const start = monotonicMs();
  let next = start;
  const read = (role: keyof CpuRoles<string>) => {
    try { return cgroupUsageUsec(readFileSync(files[role], 'utf8')); } catch { return null; }
  };
  for (;;) {
    const delay = next - monotonicMs();
    if (delay > 0) await sleep(Math.ceil(delay));
    const at = monotonicMs();
    const epochMs = Date.now();
    const usageUsec = { app: read('app'), db: read('db'), generator: read('generator') };
    const end = monotonicMs();
    samples.push({ monotonicMs: at, epochMs, readSpanMs: end - at, usageUsec });
    if (at >= stopAt()) break;
    // Stay on the fixed cadence. A late tick is evidence of a gap, so skip missed deadlines.
    next = start + (Math.floor((end - start) / intervalMs) + 1) * intervalMs;
  }
  return { samples, sampler: { threadCpuUsec: threadCpuUsage(cpuStart), elapsedMs: monotonicMs() - start } };
}

export function startBurstCpuSampler(names: CpuRoles<string>) {
  const unsupported = (reason: string) => ({ stop: () => {}, result: Promise.resolve(unavailable(reason)) });
  if (process.platform !== 'linux') return unsupported('host CPU sampling requires local Linux Docker with cgroup v2');
  let worker: Worker;
  try {
    worker = new Worker(new URL('./subscriptions-cpu-sampler.ts', import.meta.url), { workerData: names });
  } catch {
    return unsupported('could not start the burst CPU sampler worker');
  }
  let stopping = false;
  const result = new Promise<BurstCpuCapture>(resolve => {
    worker.once('message', resolve);
    worker.once('error', () => resolve(unavailable('burst CPU sampler worker failed')));
    worker.once('exit', () => resolve(unavailable('burst CPU sampler exited before reporting')));
  });
  return {
    stop: () => {
      if (stopping) return;
      stopping = true;
      // Receipt follows settlement. A forward clock shift can move the projected end
      // later by one alignment bound, and coverage adds the uncertainty again.
      worker.postMessage(monotonicMs() + tailMs + 2 * alignmentLimitMs);
    },
    result,
  };
}

if (!isMainThread && parentPort) {
  const port = parentPort;
  let stopAt = Infinity;
  port.once('message', (deadline: number) => { stopAt = deadline; });
  try {
    const files = await cgroupFiles(workerData as CpuRoles<string>);
    port.postMessage(await sampleCpuFiles(files, () => stopAt));
  } catch {
    // Docker and filesystem errors can contain absolute host paths.
    port.postMessage(unavailable('could not resolve all three local Docker cgroup v2 CPU files'));
  } finally {
    port.close();
  }
}
