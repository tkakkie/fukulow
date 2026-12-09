import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, createReadStream, openSync } from 'node:fs';
import { join } from 'node:path';
import { snapshotFile } from '../search-engines/d3r/snapshot.ts';

const stepTimeoutMs = 60 * 60 * 1000;

function backupStep(container: string, args: string[], signal: AbortSignal, output: 'ignore' | number = 'ignore') {
  signal.throwIfAborted();
  return new Promise<void>((resolve, reject) => {
    const child = spawn('docker', ['exec', container, ...args], {
      detached: true, signal, timeout: stepTimeoutMs, killSignal: 'SIGKILL', stdio: ['ignore', output, 'inherit'],
    });
    let error: Error | undefined;
    child.once('error', cause => { error = cause; });
    child.once('close', (code, killedBy) => {
      if (error) reject(error);
      else if (code === 0) resolve();
      else reject(new Error(`Stage W snapshot ${args[0]} failed (${killedBy ?? `exit ${code}`})`));
    });
  });
}

export async function preserveSnapshot(container: string, out: string, systemIdentifier: string, signal: AbortSignal) {
  await backupStep(container, ['pg_basebackup', '-U', 'fukulow', '-D', '/tmp/backfill', '-X', 'stream'], signal);
  await backupStep(container, ['pg_verifybackup', '/tmp/backfill'], signal);
  signal.throwIfAborted();
  const path = join(out, snapshotFile);
  const fd = openSync(path, 'wx', 0o600);
  try {
    await backupStep(container, ['tar', '-C', '/tmp/backfill', '-cf', '-', '.'], signal, fd);
  } finally {
    closeSync(fd);
  }
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path, {signal})) {
    hash.update(chunk);
    bytes += chunk.length;
  }
  if (!bytes) throw new Error('Stage W snapshot archive is empty');
  return {file: snapshotFile, systemIdentifier, sha256: hash.digest('hex'), bytes} as const;
}
