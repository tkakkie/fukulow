import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { join } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { allowedCpus, cpuList } from '../harness-core/cpusets.ts';
import { sets796 } from '../harness-core/frequency-layout.ts';
import { startupCgroup } from '../startup-1367-diag/startup-scope.ts';
import { bounded } from '../startup-1367-diag/browser-deadline.ts';

export type Receipt = { index: number; started_ms: number; ended_ms: number; ms: number; on_schedule: boolean;
  message: { id: string; channel: string; client: string; sender: string; seq: number; mentions: string[] } | null };

export function writer(kit: string, origin: string, fixtureJson: string, signal: AbortSignal) {
  signal.throwIfAborted();
  // Node's extra stdio pipe is a socket that Linux cannot reopen through /dev/fd.
  // Bash's process substitution relays it to an anonymous pipe while leaving stdin for the start command.
  const child = spawn('/bin/bash', ['-p', '-ec', 'exec 4< <(exec /bin/cat <&3 3<&-); exec 3<&-; exec "$@" /dev/fd/4',
    'notify413-writer', join(kit, 'writer'), origin], { stdio: ['pipe', 'pipe', 'ignore', 'pipe'], signal });
  const stdin = child.stdin as Writable;
  const stdout = child.stdout as Readable;
  const fixturePipe = child.stdio[3] as Writable;
  let readyResolve!: () => void;
  let readyReject!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyResolve = resolve; readyReject = reject; });
  const receipts: Receipt[] = [];
  const lines = createInterface({ input: stdout });
  const error = new Error('Native writer exited or emitted invalid evidence');
  let bad = false;
  lines.on('line', line => {
    if (line === 'READY') readyResolve();
    else if (line.startsWith('SEND ')) {
      try { receipts.push(JSON.parse(line.slice(5))); }
      catch { bad = true; }
    } else bad = true;
  });
  stdin.on('error', () => { bad = true; });
  fixturePipe.on('error', () => { bad = true; });
  const done = new Promise<void>((resolve, reject) => {
    child.once('error', () => reject(error));
    child.once('close', code => code === 0 && !bad ? resolve() : reject(error));
  });
  void done.then(() => readyReject(error), () => readyReject(error));
  void ready.catch(() => {});
  fixturePipe.end(fixtureJson);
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
    start(at: number) { stdin.end(at + '\n'); },
    done,
    async close() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await bounded(done.catch(() => {}), AbortSignal.timeout(5000));
    },
  };
}
