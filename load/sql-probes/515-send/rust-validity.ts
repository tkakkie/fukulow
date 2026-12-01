import type { RustArm } from './config.ts';
import type { RustCommit, afterWindow } from './database.ts';

export function verifiedTermBytes(arm: RustArm, commits: RustCommit[]) {
  if (arm === 'B') return null;
  const hex = commits[0]?.termHex;
  if (!Array.isArray(hex) || !hex.length ||
    hex.some((term, i) => typeof term !== 'string' || !/^(?:[0-9a-f]{2}){2,12}$/.test(term) || (i > 0 && hex[i - 1] >= term)) ||
    commits.some(row => row.matchesTermBytes !== true || row.termRows !== hex.length))
    throw new Error('Committed term bytes or cardinality differ within the window');
  return hex;
}

export function requireCleanWindow(wal: Awaited<ReturnType<typeof afterWindow>>['walDelta'], beforeReset: string, afterReset: string) {
  if (wal.statsReset || !beforeReset || beforeReset !== afterReset)
    throw new Error('WAL, checkpointer or database statistics reset or unavailable during the sample');
  if (wal.checkpointsInside !== 0) throw new Error('Checkpoint activity during the sample');
  if (wal.autovacuumAllTables !== 0 || wal.autovacuumInside.length)
    throw new Error('Autovacuum or watched autoanalyze activity during the sample');
}
