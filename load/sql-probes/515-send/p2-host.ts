import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname } from 'node:path';
import { Worker } from 'node:worker_threads';
import { tctl, thermalSample } from '../../harness-core/thermal.ts';
import { docker, type Stack } from '../../slice5/stack.ts';
import type { Save } from './window.ts';
import { ioWait, parseDiskstats, procCpu } from './p2-proc.ts';

export async function startHostSampler(file: string) {
  const worker = new Worker(new URL('./p2-host-worker.ts', import.meta.url), { workerData: { file } });
  let error: Error | undefined, stopping = false;
  worker.on('error', e => { error = e instanceof Error ? e : new Error(String(e)); });
  const exit = new Promise<void>(resolve => worker.once('exit', code => {
    if (!stopping || code !== 0) error ??= new Error(`worker exited ${code}`);
    resolve();
  }));
  const ready = await Promise.race([new Promise<{ at: string }>(resolve => worker.once('message', resolve)), exit]);
  const check = () => { if (error) throw new Error(`P2 host I/O sampler failed: ${error.message}`); };
  check();
  if (!ready) throw new Error('P2 host I/O sampler did not start');
  return { ...ready, check, async stop() { stopping = true; worker.postMessage('stop'); await exit; check(); } };
}

export function databaseDevices(stack: Stack) {
  const data = stack.sql('SHOW data_directory');
  const keys = docker('exec', stack.db, 'stat', '-Lc', '%Hd:%Ld', data, `${data}/pg_wal`).split('\n');
  const devices = parseDiskstats(readFileSync('/proc/diskstats', 'utf8'));
  const lookup = (key: string) => {
    if (!devices[key]) throw new Error(`PostgreSQL storage device ${key} is missing from /proc/diskstats`);
    const block = realpathSync(`/sys/dev/block/${key}`);
    // Linux reports flush requests on whole devices, even when the filesystem is on a partition.
    const flushKey = existsSync(`${block}/partition`) ? readFileSync(`${dirname(block)}/dev`, 'utf8').trim() : key;
    if (!devices[flushKey] || devices[flushKey].flushes === null)
      throw new Error(`PostgreSQL storage flush device ${flushKey} is missing counters`);
    return { device: key, name: devices[key].name, flushDevice: flushKey, flushName: devices[flushKey].name };
  };
  return { data: lookup(keys[0]), wal: lookup(keys[1]) };
}

export function beforeSampleGate(start: ReturnType<typeof procCpu>, save: Save, maxIoWaitPercent?: number) {
  const now = thermalSample(new Date());
  const tctlC = tctl(now);
  const serverIoWait = now.procStat ? ioWait(start, now.procStat) : null;
  save('pre-window.json', { at: now.at, tctlC, maxTctlC: 50, serverIoWait, maxIoWaitPercent: maxIoWaitPercent ?? null });
  if (tctlC === null || tctlC > 50) throw new Error('P2 pre-window Tctl is unavailable or above 50 °C');
  if (maxIoWaitPercent !== undefined && (!serverIoWait || serverIoWait.percent > maxIoWaitPercent))
    throw new Error('P2 pre-window server I/O wait is unavailable or above the configured limit');
}

