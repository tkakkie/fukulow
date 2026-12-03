import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { fixture } from './fixture.ts';
import { derive, phaseMetrics, type throughput } from './metrics.ts';
import type { Phase } from './phase.ts';

export const label = 'DIAGNOSTIC / NOT EVIDENCE';
export const logPrefix = label + ' | ';
export const jsonName = 'DIAGNOSTIC-wal.json';
export const markdownName = 'DIAGNOSTIC-wal.md';
export const temporaryName = 'DIAGNOSTIC-wal.json.tmp';
const unavailable = 'NOT EVALUATED';

export type Run = {
  mode: 'smoke' | 'backfill'; rows: number; startedAt: string; finishedAt?: string; current?: string;
  editTermsBlobSha: string;
  fixture?: Awaited<ReturnType<typeof fixture>>['info']; phases: Phase[]; errors: string[];
  host?: {guardChecks: number}; cleanupVerified?: boolean;
};

export function log(message: string, error = false) {
  const write = error ? console.error : console.log;
  for (const line of message.split(/\r?\n/)) write(line.startsWith(logPrefix) ? line : logPrefix + line);
}

const notes = [
  'Phase A backfill state before W1 Sends. E2 replays the same Edit targets and body pool.',
  'WAL bytes use the cluster WAL LSN. FPI and record counts come from pg_stat_wal and include background work and any concurrent manual VACUUM. App sessions close before the after-operations sample to flush their pending statistics.',
  'FPI count × block size is an upper bound on FPI payload bytes. The share uses pg_stat_wal bytes as its denominator and the bound can exceed 100%.',
  'Edits use the product term diff SQL (`server/src/messages/search/edit_terms.sql`). The JSON run header records its Git blob SHA as `editTermsBlobSha`. The SQL result row gives deleted, inserted and unchanged term counts.',
  'Deletes still count deleted terms via psql ROW_COUNT and report zero inserted or unchanged terms.',
  'Ops/s counts completions inside the fixed dispatch plan. Lag measures dispatch delay from the original slot. Backlog counts planned starts still missing at the boundary. The scheduler skips elapsed slots and does not catch up.',
  'M2 splits the dispatch plan at the client-observed VACUUM completion. Per-op WAL uses the operations boundary if VACUUM is still running. The tail LSN delta is cluster-wide. VACUUM WAL records, FPI and bytes come from the VERBOSE relation summaries, including TOAST when reported.',
  'Autovacuum overlap uses 5 s progress samples and completed table statistics. An in-progress or cancelled autovacuum can be missed or have a lower-bound duration. Completed work can span a phase boundary.',
  'The E1/E2 FPI ratio is an estimate. An Edit can allocate or touch different physical pages on the second pass.',
];

export function report(run: Run) {
  return {...run, label, evidence: false as const, notes, derived: derive(run.phases),
    phases: run.phases.map(phase => ({...phase, metrics: phaseMetrics(phase)}))};
}

const fmt = (value?: number | null) => value == null ? unavailable : Number(value.toFixed(2)).toString();
const pct = (value?: number | null) => value == null ? unavailable : `${fmt(value * 100)}%`;

function segment(title: string, window: ReturnType<typeof throughput>) {
  if (!window) return `- ${title} — ${unavailable} (no time in the plan)`;
  return `- ${title} — ${fmt(window.opsPerSecond)} ops/s, ${fmt(window.maxLagMs)} ms max lag, ` +
    `${window.started}/${window.expectedStarts} starts in the window, backlog change ${window.backlogChange}, ` +
    `${window.backlogAtEnd} starts behind at the end`;
}

export function markdown(result: ReturnType<typeof report>) {
  const lines = [`# ${label}`, '', `#689 WAL attribution, ${result.mode}, ${result.rows} Messages`, ''];
  for (const note of result.notes) lines.push(`- ${note}`);
  lines.push('', '## Per phase', '',
    '| Phase | Completed / planned | WAL bytes/op | FPI/op | FPI bytes share upper bound | Records/op | Terms deleted / inserted / unchanged per op | Latency p50 / p95 / p99 / max (ms) | Ops/s vs plan | Max lag (ms) | Checkpoints timed / requested / completed |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const {id, metrics: m} of result.phases) {
    if (!m) {
      lines.push(`| ${id} | ${unavailable} | | | | | | | | | |`);
      continue;
    }
    const {operations, latencyMs: l, checkpoints: c} = m;
    const terms = [m.termRowsDeletedPerOp, m.termRowsInsertedPerOp, m.termRowsUnchangedPerOp].map(fmt).join(' / ');
    lines.push(`| ${id} | ${operations.completed} / ${operations.planned} | ${fmt(m.walBytesPerOp)} | ${fmt(m.fpiPerOp)} | ${pct(m.fpiBytesShareUpperBound)} | ${fmt(m.recordsPerOp)} | ${terms} | ${l ? [l.p50, l.p95, l.p99, l.max].map(fmt).join(' / ') : unavailable} | ${fmt(operations.withinPlan?.opsPerSecond)} / ${operations.plannedPerSecond} | ${fmt(operations.maxLagMs)} | ${[c.timed, c.requested, c.completed].map(fmt).join(' / ')} |`);
  }
  lines.push('', '### Autovacuum overlap', '');
  for (const {id, metrics} of result.phases) {
    if (!metrics) continue;
    const detail = metrics.autovacuum.map(row => {
      if (row.overlap === null) return `${row.table} ${unavailable}`;
      if (!row.overlap) return `${row.table} no overlap observed`;
      return `${row.table} yes, ${fmt(row.estimatedOverlapMs)} ms estimated overlap, ${fmt(row.completedWorkMs)} ms completed work`;
    });
    lines.push(`- ${id} — ${detail.join(', ')}`);
  }
  const {editWalBytesPerOp, deleteWalBytesPerOp, firstTouchFpiShare, mix} = result.derived;
  lines.push('', '## Derived results', '',
    `- Edit WAL/op (E1) — ${fmt(editWalBytesPerOp)} bytes`,
    `- Delete WAL/op (D1) — ${fmt(deleteWalBytesPerOp)} bytes`,
    `- First-touch FPI share (1 − E2 FPI / E1 FPI) — ${pct(firstTouchFpiShare.value)}` +
      (firstTouchFpiShare.reason ? ` (${firstTouchFpiShare.reason})` : ''),
    `- M1 mix — ${mix ? `${fmt(mix.predictedWalBytesPerOp)} predicted from the planned split vs ${fmt(mix.measuredWalBytesPerOp)} measured WAL bytes/op (measured minus predicted ${fmt(mix.measuredMinusPredicted)})` : unavailable}`);
  const vacuum = result.phases.find(p => p.id === 'M2')?.metrics?.vacuum;
  if (vacuum) {
    const wal = vacuum.ownWal;
    lines.push('', '## M2 manual VACUUM', '',
      `- Started at ${fmt(vacuum.startedMs)} ms and ended at ${fmt(vacuum.endedMs)} ms from phase start`,
      segment('While VACUUM ran', vacuum.whileRunning), segment('After VACUUM ended', vacuum.afterEnded),
      `- VACUUM WAL — ${wal ? `${wal.wal_bytes} bytes, ${wal.wal_records} records, ${wal.wal_fpi} FPI` : unavailable}`,
      `- Cluster WAL after the operations sample — ${vacuum.tailClusterWalLsnBytes ?? 'no separate tail sample'}`);
  }
  if (result.errors.length) lines.push('', '## Run stopped', '', ...result.errors.map(error => `- ${error.replaceAll('\n', ' ')}`));
  return lines.join('\n') + '\n';
}

export function writeProgress(out: string, run: Run) {
  const temporary = join(out, temporaryName);
  writeFileSync(temporary, JSON.stringify({...run, label, evidence: false}, null, 2) + '\n', {mode: 0o600});
  renameSync(temporary, join(out, jsonName));
}

export const readProgress = (out: string): Run => JSON.parse(readFileSync(join(out, jsonName), 'utf8'));

export function writeReport(out: string, run: Run) {
  const result = report(run);
  writeProgress(out, result);
  writeFileSync(join(out, markdownName), markdown(result), {mode: 0o600});
}
