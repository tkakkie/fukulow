import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { p2Label, p2Order, p2Reading } from './p2-repeat.ts';
import { samplerCpuLoad, type samplerCpuCost } from './p2-sampler-cpu.ts';
import type { schedDeltas } from './p2-schedstat.ts';
import type { waitSummary } from './p2-waits.ts';
import type { runWindow } from './window.ts';

type Window = Awaited<ReturnType<typeof runWindow>>;
type ValidComparison = ReturnType<typeof repeatComparison>;
export type Comparison = ValidComparison | { validity: 'INVALID'; reason: string };

export function repeatComparison(windows: readonly Window[]) {
  const reading = p2Reading(windows);
  return { validity: 'VALID' as const, ...reading,
    ...(reading.reading === 'not reproduced' && { interpretation: 'R-specific tail not shown' }),
    windows: windows.map((w, i) => ({ id: p2Order[i].id, arm: w.arm, verifiedCommits: w.verifiedCommits,
      commitMs: w.appPhasesMs.commit, lockToCommitMs: w.appPhasesMs.lock_to_commit, shape: w.repeat })) };
}

type Waits = { summary: ReturnType<typeof waitSummary>; cpu: ReturnType<typeof samplerCpuCost> };
type InstrumentOverhead = ReturnType<typeof instrumentOverhead>;

function instrumentOverhead(out: string, includeMissing: boolean) {
  const read = <T>(id: string, name: string): T | undefined => {
    try { return JSON.parse(readFileSync(join(out, id, name), 'utf8')); } catch { return undefined; }
  };
  const windows = p2Order.flatMap(({ id }) => {
    const waits = read<Waits>(id, 'wait-events.json');
    if (!waits?.summary && !includeMissing) return [];
    const { periodMs, samples, spanMs, samplesPerSecond, meanGapMs, p50GapMs, p95GapMs, p99GapMs, maxGapMs, skippedTicks } = waits?.summary ?? {};
    const interval = spanMs === undefined ? null :
      { periodMs, samples, spanMs, samplesPerSecond, meanGapMs, p50GapMs, p95GapMs, p99GapMs, maxGapMs, skippedTicks };
    const after = read<{ runDelay: ReturnType<typeof schedDeltas> }>(id, 'instrument-after.json');
    const surviving = after?.runDelay?.postgres?.surviving;
    const postgresRuntimeNs = Array.isArray(surviving) ? surviving.reduce((sum, thread) => sum + thread?.runtimeNs, 0) : undefined;
    const cpu = samplerCpuLoad(waits?.cpu ?? { status: 'unavailable', reason: 'Sampler CPU counters were not recorded' },
      spanMs, postgresRuntimeNs);
    return [{ id, interval, cpu }];
  });
  return { reportOnly: true, windows };
}

function overheadMarkdown({ windows }: InstrumentOverhead) {
  if (!windows.length) return [];
  const ms = (value?: number | null) => typeof value === 'number' ? value.toFixed(3) : '—';
  const percent = (fraction: number | null) => fraction === null ? '—' : (fraction * 100).toFixed(2) + '%';
  return [
    '## Wait sampler instrument overhead (report-only)', '',
    '| Window | Nominal (ms) | Samples | Span (ms) | Samples/s | Mean gap (ms) | p50 gap (ms) | p95 gap (ms) | p99 gap (ms) | Max gap (ms) | Skipped ticks |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    ...windows.map(({ id, interval: v }) => v ?
      `| ${id} | ${v.periodMs} | ${v.samples} | ${ms(v.spanMs)} | ${ms(v.samplesPerSecond)} | ${ms(v.meanGapMs)} | ${ms(v.p50GapMs)} | ${ms(v.p95GapMs)} | ${ms(v.p99GapMs)} | ${ms(v.maxGapMs)} | ${v.skippedTicks} |` :
      `| ${id} | unavailable | — | — | — | — | — | — | — | — | — |`), '',
    'Samples/s counts inter-sample gaps over the first-to-last sample span. Relative load divides the combined sampler CPU by the schedstat runtime of the PostgreSQL tasks that survived the existing window boundaries. That denominator excludes the sampler\'s own processes, so relative load is not a share of total PostgreSQL CPU and can exceed 100%. A dash indicates an unavailable value.', '',
    '| Window | Sampler backend CPU (ms) | psql CPU (ms) | Share of one CPU | Relative load vs surviving PostgreSQL runtime |',
    '|---|---:|---:|---:|---:|',
    ...windows.map(({ id, cpu }) => cpu.status === 'unavailable' ? `| ${id} | unavailable | unavailable | — | — |` :
      `| ${id} | ${ms(cpu.backendCpuMs)} | ${ms(cpu.psqlCpuMs)} | ${percent(cpu.oneCpuShare)} | ${percent(cpu.postgresRelativeLoad)} |`), '',
    ...windows.flatMap(({ id, cpu }) => cpu.status === 'unavailable' ? [`- ${id} CPU unavailable. ${String(cpu.reason).replace(/\s+/g, ' ')}`] : []),
    '',
  ];
}

function markdown(result: Comparison, mode: string, overhead: InstrumentOverhead) {
  const lines = [`# ${p2Label} · #515 P2 repeat`, '', `Mode **${mode}** · Validity **${result.validity}**`, ''];
  if (result.validity === 'INVALID') return [...lines, result.reason, '', ...overheadMarkdown(overhead)].join('\n');
  lines.push(`Reading **${result.reading}** · ${result.matchingPairs}/4 adjacent S/R pairs met the rule.`, '');
  if (result.interpretation) lines.push(result.interpretation, '');
  lines.push(
    'The pair rule uses app COMMIT p95 of at least 3 ms in R and at least twice S. The two B windows are drift references.', '',
    '| S window | R window | S p95 (ms) | R p95 (ms) | Meets rule |', '|---|---|---:|---:|---|',
    ...result.pairs.map(p => `| ${p.sWindow} | ${p.rWindow} | ${p.sCommitP95Ms.toFixed(3)} | ${p.rCommitP95Ms.toFixed(3)} | ${p.meetsRule} |`), '',
    '| Window | Verified commits | App COMMIT p95 (ms) | Lock-to-COMMIT p95 (ms) | Server COMMIT logs |',
    '|---|---:|---:|---:|---:|',
    ...result.windows.map(w => `| ${w.id} | ${w.verifiedCommits} | ${w.commitMs?.p95?.toFixed(3) ?? '—'} | ${w.lockToCommitMs?.p95?.toFixed(3) ?? '—'} | ${w.shape?.serverCommitsLogged ?? '—'} |`), '',
    'The idle gap is estimated from neighboring app COMMIT phases in Channel sequence order. The Channel queue split uses estimated overlap with the preceding Channel slot. Both use the app trace emission time as an estimate of slot release.', '',
    '| Window | Split | Commits | Slow (≥3 ms) | Slow within group | Share of slow commits |', '|---|---|---:|---:|---:|---:|');
  for (const w of result.windows) {
    if (!w.shape) continue;
    const percent = (fraction: number | null) => fraction === null ? '—' : (fraction * 100).toFixed(1) + '%';
    const row = (label: string, value: { commits: number; slow: number; slowShare: number | null; shareOfSlowCommits: number | null }) =>
      `| ${w.id} | ${label} | ${value.commits} | ${value.slow} | ${percent(value.slowShare)} | ${percent(value.shareOfSlowCommits)} |`;
    lines.push(...w.shape.idleGap.map(v => row(v.bin, v)),
      ...Object.entries(w.shape.queue).map(([key, value]) => row(key, value)));
  }
  return [...lines, '', ...overheadMarkdown(overhead)].join('\n');
}

export function writeRepeatReport(out: string, mode: string, value: Comparison) {
  const overhead = instrumentOverhead(out, value.validity === 'VALID');
  writeFileSync(join(out, 'comparison.json'), JSON.stringify({
    ...value, mode, classification: p2Label, evidence: false, instrumentOverhead: overhead,
  }, null, 2) + '\n');
  writeFileSync(join(out, 'comparison.md'), markdown(value, mode, overhead));
}

