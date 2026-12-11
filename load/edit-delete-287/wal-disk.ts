import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { freeBytes } from '../harness-core/host.ts';

const exec = promisify(execFile);
const requiredFreeGiB = 8;
const requiredFreeBytes = requiredFreeGiB * 1024 ** 3;
const margin = `${requiredFreeGiB} GiB free (${requiredFreeBytes} bytes)`;

export async function checkWalDisk(container: string, signal: AbortSignal) {
  signal.throwIfAborted();
  let free: number;
  try {
    const {stdout} = await exec('docker', ['exec', container, 'sh', '-ec', 'df -Pk "$PGDATA/pg_wal"'], {signal, timeout: 10_000});
    free = freeBytes(stdout);
  } catch (error) {
    signal.throwIfAborted();
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Cannot read free bytes on the database WAL filesystem. Safety margin is ${margin}. ${reason}`);
  }
  if (free < requiredFreeBytes)
    throw new Error(`Diagnostic WAL requires ${margin} on the database WAL filesystem. ${free} bytes available.`);
}
