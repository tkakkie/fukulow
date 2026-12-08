import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { boundedExec, commandBudget } from '../reactions-629/bounded-exec.ts';
import { unifiedCgroup } from '../reactions-629/linux-process-cpu.ts';
import { docker } from '../first-paint-1487/stack.ts';
import type { RunStack } from './stack.ts';

export type Tick = {scheduled: number; started: number; finished: number; values: number[] | null};
type Probe = () => Promise<number[]>;

export function counter(text: string, name: string, unit = '') {
  const found = text.split('\n').map(line => line.trim().split(/\s+/)).find(([label]) => label === name);
  const n = Number(found?.[1]);
  if (!Number.isSafeInteger(n) || n < 0 || (unit && found?.[2] !== unit)) throw new Error(`Missing or invalid ${name}`);
  return n;
}

export async function collectTicks(at: number, every: number, end: () => number, signal: AbortSignal, read: Probe) {
  const rows: Tick[] = [];
  for (let scheduled = at; scheduled <= end(); scheduled += every) {
    const wait = scheduled - performance.now();
    if (wait > 0) await delay(Math.ceil(wait), undefined, {signal});
    signal.throwIfAborted();
    if (scheduled > end()) break;
    const started = performance.now();
    if (started >= scheduled + every) {
      rows.push({scheduled, started, finished: started, values: null});
      continue;
    }
    let values: number[] | null;
    try { values = await read(); } catch { values = null; }
    rows.push({scheduled, started, finished: performance.now(), values});
  }
  return rows;
}

export function checkedTicks(rows: Tick[], from: number, every: number, count: number, width: number) {
  if (rows.length !== count || !rows.every((row, i) => row.scheduled === from + every * i &&
    row.started >= row.scheduled && row.finished >= row.started && row.finished < row.scheduled + every &&
    row.values?.length === width && row.values.every(value => Number.isFinite(value) && value >= 0))) return undefined;
  return rows.map(row => row.values!);
}

export function cpuIntervals(rows: number[][], timestamps: number[], field: number) {
  return rows.slice(1).map((row, i) => (row[field] - rows[i][field]) / ((timestamps[i + 1] - timestamps[i]) * 1000));
}

const inspect = (id: string) => {
  const raw = docker(['inspect', '--format', '{{json .State}} {{.RestartCount}}', id]);
  const split = raw.lastIndexOf(' ');
  const state = JSON.parse(raw.slice(0, split)) as {Pid: number; StartedAt: string; Running: boolean; OOMKilled: boolean};
  return {...state, restarts: Number(raw.slice(split + 1))};
};

export async function processProbe(stack: RunStack, native: boolean, signal: AbortSignal) {
  const initial = inspect(stack.app);
  if (!initial.Running) throw new Error('App is unavailable');
  const virtualRead = (container: string, paths: string[]) =>
    boundedExec('docker', ['exec', container, 'cat', ...paths], commandBudget(signal));
  const root = async (pid: number) => '/sys/fs/cgroup' + unifiedCgroup(await readFile(`/proc/${pid}/cgroup`, 'utf8'));
  const appCgroup = native ? await root(initial.Pid) : '/sys/fs/cgroup';
  const cgroup = (container: string, path: string, file: string) =>
    native ? readFile(`${path}/${file}`, 'utf8') : virtualRead(container, [`${path}/${file}`]);
  const dbCgroup = native ? await root(inspect(stack.db).Pid) : '/sys/fs/cgroup';
  const events = () => cgroup(stack.app, appCgroup, 'memory.events');
  const oomKills = counter(await events(), 'oom_kill'), oomEvents = counter(await events(), 'oom');
  const rss = async () => counter(native ? await readFile(`/proc/${initial.Pid}/status`, 'utf8') :
    await virtualRead(stack.app, ['/proc/1/status']), 'VmRSS:', 'kB') * 1024;
  return {
    anon: async () => [counter(await cgroup(stack.app, appCgroup, 'memory.stat'), 'anon')],
    rss: async () => [await rss()],
    impact: async () => {
      const [app, db, bytes] = await Promise.all([cgroup(stack.app, appCgroup, 'cpu.stat'),
        cgroup(stack.db, dbCgroup, 'cpu.stat'), rss()]);
      return [counter(app, 'usage_usec'), counter(db, 'usage_usec'), bytes];
    },
    async health() {
      const now = inspect(stack.app);
      const restarted = !now.Running || now.Pid !== initial.Pid || now.StartedAt !== initial.StartedAt || now.restarts !== initial.restarts;
      if (restarted) return {restarted, oom: now.OOMKilled};
      const memory = await events();
      return {restarted, oom: now.OOMKilled || counter(memory, 'oom_kill') > oomKills || counter(memory, 'oom') > oomEvents};
    },
  };
}
