import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import type { Evidence, judge, Measurement, MetricMeasurement } from './judge.ts';

export function files(dir: string): Artifacts {
  const text = (name: string, contents: string) => writeFileSync(join(dir, name), contents, { mode: 0o600 });
  return { text, json: (name, result) => text(name, JSON.stringify(result, null, 2) + '\n') };
}

type ReportMeasurement = Pick<MetricMeasurement, 'http'> & { capture?: Measurement['capture'] };
type ReportEvidence = Pick<Evidence, 'mode' | 'base' | 'candidate'> & {
  pairs: { measurements: Partial<Record<'base' | 'W0' | 'W1', ReportMeasurement>> }[][];
};
type ReportResult = Pick<ReturnType<typeof judge>, 'verdict' | 'invalid' | 'fails' | 'medians'>;

export function summary(evidence: ReportEvidence, result: ReportResult, title = '#1579 Channel list') {
  const lines = ['# ' + title + ' · ' + result.verdict, '', 'Mode ' + evidence.mode + '.',
    'Base `' + evidence.base + '`, candidate `' + evidence.candidate + '`.'];
  for (const reason of [...result.invalid, ...result.fails]) lines.push('', '- ' + reason);
  if (result.medians) {
    const n = (value: number) => value.toFixed(3);
    const { W0, W1 } = result.medians;
    lines.push('', '| Serial ratio | W0/base | W1/base |', '|---|---:|---:|',
      '| HTTP p50 | ' + n(W0.serial.httpP50) + ' | ' + n(W1.serial.httpP50) + ' |',
      '| SQL plain median | ' + n(W0.serial.sqlPlainP50) + ' | ' + n(W1.serial.sqlPlainP50) + ' |',
      '', '| Lane | Clients | W0/base TPS | W0/base p95 | W1/base TPS | W1/base p95 |',
      '|---|---:|---:|---:|---:|---:|');
    for (const lane of ['pgbench', 'http'] as const) W0[lane].forEach((row, i) => {
      lines.push('| ' + [lane, row.clients, n(row.tps), n(row.p95), n(W1[lane][i].tps), n(W1[lane][i].p95)].join(' | ') + ' |');
    });
  }
  lines.push('', '| Pair | Variant | Decoded body bytes | HTTP p95/p99 at 1, 4, 8, 16 clients (ms) | HTTP errors |',
    '|---:|---|---:|---|---|');
  for (const [i, pair] of evidence.pairs.entries()) for (const arm of pair) {
    for (const [variant, m] of Object.entries(arm.measurements)) {
      const bytes = m.capture?.evidence?.bytes ?? m.http.serial.memberResults[0]?.bodies[0]?.bytes ??
        m.http.levels.flatMap(row => row.memberResults[0]?.bodies ?? [])[0]?.bytes;
      const tails = m.http.levels.map(row => row.latency ? row.latency.p95.toFixed(2) + '/' + row.latency.p99.toFixed(2) : '—');
      const errors = [m.http.serial, ...m.http.levels].flatMap(row => Object.entries(row.statuses)
        .filter(([status]) => !/^2\d\d$/.test(status))
        .map(([status, count]) => count + ' × ' + status + ' (' + (row.duration ? row.clients + ' clients' : 'serial') + ')'));
      lines.push('| ' + [i + 1, variant, bytes ?? '—', tails.join(', '), errors.join(', ') || '—'].join(' | ') + ' |');
    }
  }
  lines.push('', 'See results.json and the per-window artifacts for raw samples, decoded bytes, plans and host evidence.');
  return lines.join('\n') + '\n';
}
