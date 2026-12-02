import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { p2Label, p2Order, p2Reading } from './p2-repeat.ts';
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

function markdown(result: Comparison, mode: string) {
  const lines = [`# ${p2Label} · #515 P2 repeat`, '', `Mode **${mode}** · Validity **${result.validity}**`, ''];
  if (result.validity === 'INVALID') return [...lines, result.reason, ''].join('\n');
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
  return [...lines, ''].join('\n');
}

export function writeRepeatReport(out: string, mode: string, value: Comparison) {
  writeFileSync(join(out, 'comparison.json'), JSON.stringify({ ...value, mode, classification: p2Label, evidence: false }, null, 2) + '\n');
  writeFileSync(join(out, 'comparison.md'), markdown(value, mode));
}

