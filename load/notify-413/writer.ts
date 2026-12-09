import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import { allowedCpus, cpuList } from '../harness-core/cpusets.ts';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { startupCgroup } from '../startup-1367-diag/startup-scope.ts';
import { bounded } from '../startup-1367-diag/browser-deadline.ts';

export type Receipt = { index: number; started_ms: number; ended_ms: number; ms: number; on_schedule: boolean;
  message: { id: string; channel: string; client: string; sender: string; seq: number; mentions: string[] } | null };

export function writer(kit: string, origin: string, fixture: string, signal: AbortSignal) {
  const child = spawn(join(kit, 'writer'), [origin, fixture], { stdio: ['pipe', 'pipe', 'ignore'], signal });
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const receipts: Receipt[] = [];
  const lines = createInterface({ input: child.stdout });
  const error = new Error('Native writer exited or emitted invalid evidence');
  let bad = false;
  lines.on('line', line => {
    if (line === 'READY') readyResolve();
    else if (line.startsWith('SEND ')) {
      try { receipts.push(JSON.parse(line.slice(5))); }
      catch { bad = true; }
    } else bad = true;
  });
  child.stdin.on('error', () => { bad = true; });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(error));
    child.once('close', code => code === 0 && !bad ? resolve() : reject(error));
  });
  void done.then(() => readyReject(error), () => readyReject(error));
  void ready.catch(() => {});
  return { receipts,
    async ready() { await bounded(ready, AbortSignal.any([signal, AbortSignal.timeout(60_000)])); },
    verify(owner: string) {
      if (!child.pid) throw error;
      const p = `/proc/${child.pid}`;
      const cgroup = readFileSync(p + '/cgroup', 'utf8').trim();
      const affinity = cpuList(allowedCpus(readFileSync(p + '/status', 'utf8')));
      if (cgroup !== '0::' + startupCgroup(owner) || affinity !== cpuList(sets796.client)) {
        throw new Error('Native writer placement differs from #796 client scope');
      }
      return { pid: child.pid, cgroup, affinity };
    },
    start(at: number) { child.stdin.end(at + '\n'); },
    done,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await bounded(done.catch(() => {}), AbortSignal.timeout(5000));
    },
  };
}
