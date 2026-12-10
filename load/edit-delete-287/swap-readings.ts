import { readFile } from 'node:fs/promises';
import { measurementSlice } from '../harness-core/frequency-layout.ts';
import { parseMeminfo } from '../harness-core/host-record.ts';
import { boundedExec, commandBudget } from '../reactions-629/bounded-exec.ts';
import { unifiedCgroup } from '../reactions-629/linux-process-cpu.ts';
import { counter } from './process-series.ts';

type Reading<T> = {value: T; reason?: never} | {value: null; reason: string};
type Read = (path: string) => Promise<string>;
const missing = (reason: string) => ({value: null, reason} as const);
const found = <T>(value: T): Reading<T> => ({value});
export const failureReason = (error: unknown) => error instanceof Error ? error.message : String(error);

async function readValue<T>(read: Read, path: string, parse: (text: string) => T): Promise<Reading<T>> {
  try { return found(parse(await read(path))); }
  catch (error) { return missing(`${path}: ${failureReason(error)}`); }
}

function integer(raw: string, name: string) {
  const n = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(n)) throw new Error(`Invalid ${name}`);
  return n;
}

const readText: Read = path => readFile(path, 'utf8');

export async function readHostSwap(read = readText) {
  const [vmstat, meminfo] = await Promise.all([
    readValue(read, '/proc/vmstat', text => text),
    readValue(read, '/proc/meminfo', parseMeminfo),
  ]);
  const pages = (name: string) => {
    if (vmstat.value === null) return vmstat;
    try { return found(counter(vmstat.value, name)); }
    catch (error) { return missing(failureReason(error)); }
  };
  const kib = (name: string) => {
    if (meminfo.value === null) return meminfo;
    const value = meminfo.value[name];
    return Number.isSafeInteger(value) ? found(value) : missing(`Missing or invalid ${name}`);
  };
  return {pswpin: pages('pswpin'), pswpout: pages('pswpout'), swapTotalKiB: kib('SwapTotal'), swapFreeKiB: kib('SwapFree')};
}

type Inspect = (container: string, signal: AbortSignal) => Promise<string>;
const inspect: Inspect = (container, signal) => boundedExec('docker',
  ['inspect', '--format', '{{.Id}} {{.State.Pid}}', container], commandBudget(signal));

export async function swapContainer(container: string, native: boolean, signal: AbortSignal,
  read = readText, inspectContainer = inspect) {
  let id: Reading<string>;
  let pid: string;
  try {
    const [fullId, processId] = (await inspectContainer(container, signal)).trim().split(/\s+/);
    if (!/^[a-f0-9]{64}$/.test(fullId) || !fullId.startsWith(container)) throw new Error('Docker did not return the full container ID');
    id = found(fullId);
    pid = processId;
  } catch (error) {
    const failed = missing(failureReason(error));
    return {id: failed, cgroup: failed};
  }
  if (!native) return {id, cgroup: missing('Host cgroup v2 is unavailable in smoke mode')};
  if (!/^[1-9]\d*$/.test(pid)) return {id, cgroup: missing('Container is not running')};
  const cgroup = await readValue(read, `/proc/${pid}/cgroup`, text => {
    const path = unifiedCgroup(text);
    if (path !== `/${measurementSlice}/docker-${id.value}.scope`) throw new Error('Cgroup does not match the full container ID in the measurement slice');
    return path;
  });
  return {id, cgroup};
}

export async function readContainerSwap(identity: Awaited<ReturnType<typeof swapContainer>>, read = readText) {
  const {cgroup} = identity;
  if (cgroup.value === null) return {...identity, swapCurrentBytes: cgroup, swapMaxBytes: cgroup, pgmajfault: cgroup};
  const root = '/sys/fs/cgroup' + cgroup.value;
  const [swapCurrentBytes, swapMaxBytes, pgmajfault] = await Promise.all([
    readValue(read, `${root}/memory.swap.current`, text => integer(text.trim(), 'memory.swap.current')),
    readValue(read, `${root}/memory.swap.max`, text => text.trim() === 'max' ? 'max' as const : integer(text.trim(), 'memory.swap.max')),
    readValue(read, `${root}/memory.stat`, text => counter(text, 'pgmajfault')),
  ]);
  return {...identity, swapCurrentBytes, swapMaxBytes, pgmajfault};
}

export function counterDelta(current: Reading<number>, previous?: Reading<number>): Reading<number> {
  if (current.value === null) return current;
  if (!previous) return missing('No previous sample in this block');
  if (previous.value === null) return missing(`Previous reading unavailable: ${previous.reason}`);
  if (current.value < previous.value) return missing('Counter decreased since the previous sample');
  return found(current.value - previous.value);
}
