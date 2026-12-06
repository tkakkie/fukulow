import { execFile } from 'node:child_process';
import { mkdirSync, lstatSync } from 'node:fs';
import { loadavg } from 'node:os';
import { promisify } from 'node:util';
import { busy, refuseBusy } from './host.ts';

const exec = promisify(execFile);
export function refuseBrowserRun(out: string, platform: string = process.platform, busyPath = busy) {
  if (platform !== 'darwin') throw new Error('Browser diagnostic requires macOS');
  refuseBusy(busyPath);
  if (lstatSync(out, { throwIfNoEntry: false })) throw new Error('Diagnostic output directory already exists');
}

export function createBrowserOutput(out: string) {
  // Non-recursive creation is also the atomic overwrite guard.
  mkdirSync(out, { mode: 0o700 });
}

export function watchCpu(save: (data: object) => void) {
  let inProgress: Promise<void> | undefined;
  async function sample() {
    const at = performance.now();
    let processes: Array<{ pid: number; group: string; cpu: number; cpuTime: string }> | null = null;
    try {
      const { stdout } = await exec('ps', ['-ww', '-axo', 'pid=,ppid=,%cpu=,time=,comm='], { timeout: 2500, maxBuffer: 8 * 1024 ** 2 });
      const entries = stdout.split('\n').flatMap(line => {
        const match = /^\s*(\d+)\s+(\d+)\s+([\d.]+)\s+([\d:.]+)\s+(.*)$/.exec(line);
        return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), cpu: Number(match[3]), cpuTime: match[4], comm: match[5] }] : [];
      });
      const parents = new Map(entries.map(item => [item.pid, item.ppid]));
      const own = (pid: number) => {
        for (let i = 0; pid > 1 && i < 64; i++, pid = parents.get(pid) ?? 1) if (pid === process.pid) return true;
        return false;
      };
      processes = entries.flatMap(({ pid, cpu, cpuTime, comm }) => {
        if (own(pid) && /(?:chromium|chrome|headless_shell)/i.test(comm)) return [{ pid, cpu, cpuTime, group: 'Chromium' }];
        if (/(docker.*(virtualization|hyperkit|vmm)|vpnkit|qemu-system|krunkit|vfkit)/i.test(comm)) {
          return [{ pid, cpu, cpuTime, group: 'Docker VM' }];
        }
        return [];
      });
    } catch { /* Missing CPU samples remain unavailable. */ }
    save({ at, end: performance.now(), load1: loadavg()[0], nodeCpu: process.cpuUsage(), processes });
  }
  const tick = () => {
    if (!inProgress) inProgress = sample().finally(() => { inProgress = undefined; });
  };
  const timer = setInterval(tick, 5000);
  tick();
  return async () => { clearInterval(timer); await inProgress; };
}
