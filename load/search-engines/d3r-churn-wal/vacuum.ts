import { spawn } from 'node:child_process';
import { db } from '../d3r-churn/design.ts';
import { withSession } from '../d3r-churn/session.ts';
import type { Wal } from './sampling.ts';

export function verboseWal(verbose: string): Wal | null {
  const rows = [...verbose.matchAll(/^WAL usage: (\d+) records, (\d+) full page images, (\d+) bytes, (\d+) buffers full$/gm)];
  if (!rows.length || rows.length !== (verbose.match(/^WAL usage:/gm)?.length ?? 0)) return null;
  const wal = {wal_records: 0, wal_fpi: 0, wal_bytes: 0, wal_buffers_full: 0};
  for (const [, records, fpi, bytes, full] of rows) {
    wal.wal_records += Number(records);
    wal.wal_fpi += Number(fpi);
    wal.wal_bytes += Number(bytes);
    wal.wal_buffers_full += Number(full);
  }
  return wal;
}

export type ManualVacuum = {startedMs: number; endedMs: number; wal: Wal | null; verbose: string};

export async function vacuumSession<T>(container: string, signal: AbortSignal,
  work: (run: (start: number) => Promise<ManualVacuum>) => Promise<T>) {
  const stderr: Buffer[] = [];
  let vacuum: ManualVacuum | undefined;
  const result = await withSession(container, db, false, 'M2 manual VACUUM', async sql => {
    await sql('SELECT 1;');
    return work(async start => {
      const startedMs = performance.now() - start;
      await sql('VACUUM (VERBOSE) public.message_search_terms;');
      const endedMs = performance.now() - start;
      vacuum = {startedMs, endedMs, verbose: '', wal: null};
      return vacuum;
    });
  }, (file, args) => {
    const child = spawn(file, args);
    child.stderr.on('data', (chunk: Buffer) => { stderr.push(chunk); });
    const abort = () => child.kill('SIGKILL');
    signal.addEventListener('abort', abort, {once: true});
    child.once('close', () => signal.removeEventListener('abort', abort));
    if (signal.aborted) abort();
    return child;
  });
  if (vacuum) {
    // Once psql closes, its stderr pipe has delivered all VERBOSE notices.
    vacuum.verbose = Buffer.concat(stderr).toString('utf8').trim();
    vacuum.wal = verboseWal(vacuum.verbose);
  }
  return result;
}
