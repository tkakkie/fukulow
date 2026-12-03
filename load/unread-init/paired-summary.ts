import { separateTransactionRace, type evaluatePoint, type Decision, type Verdict } from './paired-gates.ts';

type PointResult = ReturnType<typeof evaluatePoint>;
type Distribution = PointResult['rowWrites'];
const fmt = (n: number) => n.toFixed(3);
const point = (p: PointResult) => `${p.point.operation} / ${p.point.topics} × ${p.point.members}`;
const arm = (values: Distribution['eager']) => `${fmt(values.median)} / ${fmt(values.p95)}`;
const bound = (data: Distribution) => data.bounds ? fmt(data.bounds.upper) : '—';
const cells = (data: Distribution) => `${arm(data.eager)} | ${arm(data.d)} | ${arm(data.pairedDelta)}`;
const status = (d: Decision, pairs: number) =>
  `${d.verdict} (${d.reason}${d.verdict === 'inconclusive' ? `, ${pairs} paired repeats` : ''})`;

export function pairedSummary(points: PointResult[], pilot: boolean, verdict: Verdict, elapsed: number) {
  const rows = [
    `# #1330 Eager vs D${pilot ? ' — DIAGNOSTIC / NOT EVIDENCE' : ''}`, '',
    `Overall gate: **${verdict}**. Completed ${points.length} matrix points in ${elapsed.toFixed(1)} s. See metadata.json for revision, SQL, host and Docker pins.`, '',
    '## Latency / #135 hold', '',
    'Milliseconds. Write latency includes COMMIT and EXPLAIN instrumentation. Sender added wait subtracts the warm, uncontended sender COMMIT from a disposable clone. The writer pre-acquires #135 on the probed Channel to force overlap. The hold bracket measures this controlled hold through release at COMMIT.', '',
    '| Operation / Topics × Members | Metric | Eager median / p95 | D median / p95 | Paired Δ median / p95 | Gate |',
    '|---|---|---:|---:|---:|---|',
  ];
  for (const p of points) {
    const { latency, sender, hold } = p;
    rows.push(`| ${point(p)} | access change | ${cells(latency)} | ${status(latency.gate, latency.deltas.length)} |`,
      `| ${point(p)} | sender added wait | ${cells(sender)} | ${status(sender.gate, sender.deltas.length)} |`,
      `| ${point(p)} | #135 hold lower end | ${arm(hold.lower.eager)} | ${arm(hold.lower.d)} | ${arm(hold.pairedDeltaLower.pairedDelta)} | bracket |`,
      `| ${point(p)} | #135 hold upper end | ${arm(hold.upper.eager)} | ${arm(hold.upper.d)} | ${arm(hold.pairedDeltaUpper.pairedDelta)} | ${status(hold.gate, hold.upper.deltas.length)} |`);
  }
  rows.push('', '## Durable rows / WAL amplification', '',
    'D retains the eager rows, including 10,001,000 inserted positions at public 10,000 × 1,000. Regrant counts the cascade deletes and inserts. WAL and full-page images (FPI) cover the access writer through COMMIT. Raw results also retain the cluster WAL window, which includes the sender and background activity.', '',
    '| Operation / Topics × Members | Metric | Eager median / p95 | D median / p95 | Paired Δ median / p95 | Gate |',
    '|---|---|---:|---:|---:|---|');
  for (const p of points) rows.push(
    `| ${point(p)} | inserted positions | ${cells(p.insertedRows)} | equality asserted |`,
    `| ${point(p)} | position row writes | ${cells(p.rowWrites)} | equality asserted |`,
    `| ${point(p)} | WAL bytes | ${cells(p.walBytes)} | ${status(p.walBytes.gate, p.walBytes.deltas.length)} |`,
    `| ${point(p)} | WAL FPI | ${cells(p.walFpi)} | supporting metric |`);
  rows.push('', '## Read gate', '',
    'Milliseconds. Each clone supplies its warmed median and p95. Entries list the median of each clone statistic across clone pairs. Δ is D minus Eager within each pair. The exact one-sided 95% upper bounds use clone pairs as independent samples. A positive lower bound fails regardless of the uncertainty allowance. Each plan and flag is retained in the artifacts.', '',
    '| Operation / Topics × Members | Cell | Eager median / p95 | D median / p95 | Paired Δ median / p95 | Upper bound median / p95 | Allowance median / p95 | Gates median / p95 / plans |',
    '|---|---|---:|---:|---:|---:|---:|---|');
  for (const p of points) for (const r of p.reads) {
    const pair = (stats: 'eager' | 'd' | 'pairedDelta') => `${fmt(r.median[stats].median)} / ${fmt(r.p95[stats].median)}`;
    const budget = (data: Distribution) => fmt(Math.max(0.05 * data.eager.median, 0.1));
    const repeats = r.median.deltas.length;
    rows.push(`| ${point(p)} | ${r.cell} | ${pair('eager')} | ${pair('d')} | ${pair('pairedDelta')} | ${bound(r.median)} / ${bound(r.p95)} | ${budget(r.median)} / ${budget(r.p95)} | ${status(r.medianGate, repeats)} / ${status(r.p95Gate, repeats)} / ${status(r.plansGate, repeats)} |`);
  }
  rows.push('', '## Read sessions', '',
    '| Operation / Topics × Members | Trial | Cache condition | Prepared statement (generic plans / custom plans) |',
    '|---|---|---|---|');
  for (const p of points) for (const s of p.readSessions) {
    const prepared = s.preparedStatements.map(({ name, generic_plans, custom_plans }) =>
      `${name} (${generic_plans} / ${custom_plans})`).join(', ');
    rows.push(`| ${point(p)} | ${s.variant} #${s.repeat + 1} | ${s.cacheCondition} | ${prepared} |`);
  }
  rows.push('', '## Correctness evidence', '',
    `Separate-transaction revoke/regrant gate: **${separateTransactionRace.verdict}**. Run the candidate integration test \`${separateTransactionRace.test}\` for race evidence.`, '',
    '| Operation / Topics × Members | SQL oracle gate | Harness point verdict |', '|---|---|---|');
  for (const p of points) rows.push(`| ${point(p)} | ${status(p.correctness, p.latency.deltas.length)}${p.mismatches.length ? ` (${JSON.stringify(p.mismatches)})` : ''} | ${p.verdict} |`);
  return rows.join('\n') + '\n';
}
