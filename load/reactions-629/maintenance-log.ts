import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { judgeMaintenance } from './maintenance.ts';

const exec = promisify(execFile);
type Intervals = NonNullable<Parameters<typeof judgeMaintenance>[2]>;
const timestamp = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d\.\d+) UTC \[(\d+)\] (?:\[[^\]]*\] )?LOG:\s+(.*)$/;
const automaticMaintenance = /^automatic (?:(?:aggressive )?(vacuum)(?: to prevent wraparound)?|(analyze)) of table/;

export async function containerLogs(container: string, since?: string) {
  const { stdout, stderr } = await exec('docker', ['logs', ...(since ? ['--since', since] : []), container], { maxBuffer: 32 * 1024 * 1024, timeout: 20000 });
  return stdout + stderr;
}

export function maintenanceIntervals(log: string): Intervals | null {
  const result: Array<Intervals[number]> = [];
  const checkpoints = new Map<string, number>();
  let usable = false;
  const records = log.split(/\n(?=\d{4}-\d\d-\d\d \d\d:)/);
  for (const record of records) {
    const [line, ...detail] = record.split('\n');
    const parsed = timestamp.exec(line);
    if (!parsed) continue;
    const [, day, time, pid, message] = parsed;
    if (message.startsWith('duration:')) continue;
    const endMs = Date.parse(day + 'T' + time + 'Z');
    if (!Number.isFinite(endMs)) return null;
    usable = true;
    if (message.startsWith('checkpoint starting:')) {
      if (checkpoints.has(pid)) return null;
      checkpoints.set(pid, endMs);
    } else if (message.startsWith('checkpoint complete:')) {
      const startMs = checkpoints.get(pid);
      if (startMs === undefined) return null;
      checkpoints.delete(pid);
      result.push({ kind: 'checkpoint', startMs, endMs });
    } else if (message.startsWith('checkpoint skipped')) {
      checkpoints.delete(pid);
    } else {
      const operation = automaticMaintenance.exec(message);
      if (!operation) continue;
      const entry = /^ "([^."]+)\.([^."]+\.[^."]+)"[\s\S]*?elapsed: ([\d.]+) s/.exec(
        [message.slice(operation[0].length), ...detail].join('\n'));
      if (!entry) return null;
      const [, database, relation, seconds] = entry;
      if (database !== 'fukulow') continue;
      // PostgreSQL rounds the elapsed duration printed in these log records.
      const roundingMs = 1000 * 10 ** -(seconds.split('.')[1]?.length ?? 0);
      result.push({ kind: operation[1] ? 'autovacuum' : 'autoanalyze',
        startMs: endMs - Number(seconds) * 1000 - roundingMs, endMs, relation });
    }
  }
  for (const startMs of checkpoints.values()) result.push({ kind: 'checkpoint', startMs, endMs: null });
  return usable ? result : null;
}
