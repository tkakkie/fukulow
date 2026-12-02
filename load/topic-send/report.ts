import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { dump } from '../diag-621/c3-runtime.ts';
import type { Mode } from '../harness-core/stages.ts';
import { attribution } from './attribution.ts';
import { judgments, rehearsal } from './judge.ts';
import type { Pins } from './pins.ts';
import { cellId, schedule, seconds } from './plan.ts';
import type { Result } from './validity.ts';

export function report(out: string, mode: Mode, pins: Pins | undefined, results: Result[], attempts: Result[], problems: string[]) {
  const qualified = results.map(row => ({ ...row, reasons: [...row.reasons, ...problems] }));
  const criteria = mode === 'recorded' ? judgments(qualified) : [];
  const deltas = mode === 'recorded' ? attribution(qualified) : [];
  const gate = mode === 'rehearsal' ? rehearsal(qualified) : undefined;
  const summary = { mode, pins, outcome: mode === 'recorded' ? 'DIAGNOSTIC' : 'NOT EVALUATED',
    evidence: mode === 'recorded' && !problems.length, problems, criteria, attribution: deltas, rehearsal: gate, results: qualified, attempts };
  dump(resolve(out, 'summary.json'), summary);
  const markdown = ['# Topic-send diagnostic', '',
    `Mode \`${mode}\` · ${summary.outcome}`, '',
    ...(pins ? [`Commit \`${pins.commit}\` · #758 ${pins.includes758 ? 'included' : 'absent'}`, ''] : []),
  ];
  if (problems.length) markdown.push('## Series validity', '', ...problems.map(reason => `- ${reason}`), '');
  if (gate) markdown.push('## Rehearsal gate', '',
    `Patched/plain median send p95 ratio ${gate.ratio?.toFixed(4) ?? 'unavailable'}. Recorded run ${gate.ready ? 'eligible' : 'stopped'}.`,
    'Rehearsal results carry no measurement verdict.', '');
  if (criteria.length) {
    markdown.push('## Criteria', '', '| Rate | Arm | Criterion | Verdict | X / M | Rounds | Notes |',
      '|---|---|---|---|---:|---|---|');
    for (const { rate, arm, criteria: rows } of criteria) for (const row of rows) {
      const notes = [row.censored ? 'censored' : '', row.reason,
        row.edgeBacklog?.length ? `edge backlog above 1% in round(s) ${row.edgeBacklog.join(', ')}` : ''].filter(Boolean).join('. ');
      markdown.push(`| ${rate} | ${arm} | ${row.id} | ${row.status} | ${row.ratio?.toFixed(4) ?? '—'} | ${row.rounds.join(', ')} | ${notes} |`);
    }
    markdown.push('', 'S2 send latency is reported per cell and censored.', '',
      '## Path attribution', '',
      '| Rate | Contrast | Paired rounds | Send p95 Δ ms | Pre-admission mean Δ ms | DM Topic check mean Δ ms | Slot hold p50 Δ ms |',
      '|---|---|---|---:|---:|---:|---:|');
    const ms = (value: { delta: number } | null) => value?.delta.toFixed(3) ?? '—';
    for (const row of deltas) markdown.push(
      `| ${row.rate} | ${row.x} − ${row.reference} | ${row.rounds.join(', ')} | ${ms(row.sendP95Ms)} | ` +
      `${ms(row.preAdmissionMeanMs)} | ${ms(row.dmTopicCheckMeanMs)} | ${ms(row.slotP50Ms)} |`);
    markdown.push('', 'Read the R − TE client delta alongside the pre-admission delta. The preparation and slot-phase deltas are in summary.json.', '');
  }
  markdown.push('## Cells', '');
  for (const row of attempts) {
    const { sample } = row;
    const send = sample?.send;
    const details = send ? ` · send ${send.accepted}/${send.offered} accepted (${(send.accepted / seconds.window).toFixed(2)}/s)` +
      ` · ${send.dropped} dropped · ${sample.channelQueueFull} queue-full · successful p50/p95/p99 ` +
      `${[send.p50, send.p95, send.p99].map(value => value?.toFixed(2) ?? '—').join('/')} ms` +
      (row.cell.rate === 'S2' ? ' (censored)' : '') : '';
    markdown.push(`- ${cellId(row.cell)}${details} · ${row.reasons.length ? `INVALID · ${row.reasons.join('. ')}` : 'valid'}`);
  }
  writeFileSync(resolve(out, 'summary.md'), markdown.join('\n') + '\n');
  return summary;
}

export function requireRehearsal(raw: unknown, pins: Pins) {
  const record = raw as { mode?: Mode; pins?: Pins; problems?: string[]; results?: Result[] };
  const expected = schedule('rehearsal');
  if (record?.mode !== 'rehearsal' || record.problems?.length !== 0 ||
      !record.pins || (Object.keys(pins) as (keyof Pins)[]).some(key => pins[key] !== record.pins?.[key]) ||
      record.results?.length !== expected.length || expected.some((cell, i) => {
        const row = record.results?.[i];
        return !row?.sample || row.reasons.length > 0 || cellId(row.cell) !== cellId(cell) ||
          row.cell.rate !== cell.rate || row.cell.arm !== cell.arm || row.cell.image !== cell.image;
      }) || !rehearsal(record.results).ready) {
    throw new Error('Recorded run requires a clean rehearsal and passing overhead gate on the same pins');
  }
}
