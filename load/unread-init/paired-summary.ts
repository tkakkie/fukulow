import { separateTransactionRace, type evaluatePoint, type Decision, type Verdict } from './paired-gates.ts';
import { pointName, type ExtensionLink } from './paired-extension.ts';
import { decisionAlpha, lookSchedule } from './paired-rules.ts';

type PointResult = ReturnType<typeof evaluatePoint>;
type Distribution = PointResult['rowWrites'];
const fmt = (n: number) => n.toFixed(3);
const point = (p: PointResult) => `${p.point.operation} / ${p.point.topics} × ${p.point.members}`;
const arm = (values: Distribution['eager']) => `${fmt(values.median)} / ${fmt(values.p95)}`;
const bound = (data: Distribution) => data.bounds ? fmt(data.bounds.upper) : '—';
const cells = (data: Distribution) => `${arm(data.eager)} | ${arm(data.d)} | ${arm(data.pairedDelta)}`;
const status = (d: Decision, pairs: number) =>
  `${d.verdict} (${d.reason}${d.verdict === 'inconclusive' ? `, ${pairs} paired repeats` : ''})`;

export const pairedLimitations = [
  'Artificial synchronisation before writer COMMIT can add sender wait that differs between Eager and D because lock hold patterns and acquisition order can differ. The multi-Channel sender gates measure wait under this synchronisation and do not establish production behaviour.',
] as const;

export function pairedSummary(points: PointResult[], pilot: boolean, verdict: Verdict, elapsed: number,
    extension?: ExtensionLink, rehearsalGate?: Verdict) {
  const rows = [
    `# #1330 Eager vs D${rehearsalGate ? ' — REHEARSAL / NOT EVIDENCE' : pilot ? ' — DIAGNOSTIC / NOT EVIDENCE' : ''}`, '',
    `Overall gate: **${verdict}**. Completed ${points.length} matrix points in ${elapsed.toFixed(1)} s. See metadata.json for revision, SQL, host and Docker pins.`, '',
    ...(rehearsalGate ? [`Rehearsal gate: **${rehearsalGate}** (app roles, frontier path, SQL oracle and read plans).`, ''] : []),
    '## Limitations', '',
    ...pairedLimitations.map(limitation => `- ${limitation}`), '',
    '## Scheduled looks', '',
    `The exact one-sided sign bounds use Bonferroni spending over looks per gate and decision direction. Look 1 spends 1/32, the smallest attainable tail with five pairs. The remaining budget is split equally across the later looks. The sum is ${decisionAlpha} per direction, including when earlier results determine whether to continue. A fail is final at any look. Inconclusive points at the last look remain inconclusive.`, '',
    '| Look | Cumulative pairs | One-sided alpha |',
    '|---|---:|---:|',
    ...lookSchedule.map(look => `| ${look.index} | ${look.cumulativePairs} | ${look.alpha} |`), '',
    ...(extension ? [`Added ${extension.repeats} pairs to each of ${extension.points.length} selected points for look ${extension.look.index} (${extension.look.cumulativePairs} cumulative pairs, one-sided alpha ${extension.look.alpha}). The parent run in metadata.json holds earlier raw trial evidence.`, ''] : []),
    '| Point | Look reached | Cumulative pairs | One-sided alpha |',
    '|---|---:|---:|---:|',
    ...points.map((p, i) => `| ${pointName(p.point, i)} | ${p.look?.index ?? 'diagnostic pilot'} | ${p.latency.deltas.length} | ${p.look?.alpha ?? '—'} |`), '',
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
  rows.push('', '## Eager function tracking diagnostic', '',
    'Writer latency through COMMIT in milliseconds. The tracking-on column is a single evidence trial for each point. Only tracking-off pairs enter inference.', '',
    '| Operation / Topics × Members | Evidence writer (pl) | Timed writer median (none) |',
    '|---|---:|---:|');
  for (const p of points) {
    const { evidencePlMs, timedNoneMedianMs } = p.eagerTrackingDiagnostic;
    rows.push(`| ${point(p)} | ${Number.isFinite(evidencePlMs) ? fmt(evidencePlMs) : '—'} | ${fmt(timedNoneMedianMs)} |`);
  }
  rows.push('', '## Multi-Channel sender probe', '',
    'Each arm runs a second access change in a fresh clone. Ten connected senders start together when PostgreSQL shows the first #135 request made by the access change. The writer submits COMMIT after all senders reach #135 or finish, so short mutations still overlap sender attempts. Raw trial artifacts retain each Channel’s sender latency, warm uncontended baseline, added wait, observed advisory wait and one-based writer acquisition index. Private control Channels have no writer acquisition index.', '',
    'Affected Channels gate on the paired D-minus-Eager difference in the per-trial maximum added wait. Unaffected controls use the same gate on their own maximum. A positive lower bound fails, a nonpositive upper bound passes, and a bound that allows an increase is inconclusive.', '',
    '| Operation / Topics × Members | Channel group / statistic | Eager median / p95 | D median / p95 | Paired Δ median / p95 | Gate |',
    '|---|---|---:|---:|---:|---|');
  for (const p of points) for (const group of ['affected', 'controls'] as const) {
    const data = p.multiChannel[group];
    if (!data) continue;
    rows.push(`| ${point(p)} | ${group} max | ${cells(data.max)} | ${status(data.gate, data.max.deltas.length)} |`,
      `| ${point(p)} | ${group} median | ${cells(data.median)} | supporting metric |`);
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
    'Milliseconds. Each clone supplies its warmed median and p95. Entries list the median of each clone statistic across clone pairs. Δ is D minus Eager within each pair. The exact one-sided bounds use independent clone pairs at the alpha for each point’s latest look. A positive lower bound fails regardless of the uncertainty allowance. Each plan and flag is retained in the artifacts.', '',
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
    'The pairs JSON records each timed workload session’s role and track_functions setting. Per-point frontier JSON records both writers’ before/after function counters from separate evidence clones for each arm. Extensions reuse the original frontier evidence.', '',
    '| Operation / Topics × Members | Runtime role | Frontier path | SQL oracle gate | Harness point verdict |',
    '|---|---|---|---|---|');
  for (const p of points) rows.push(`| ${point(p)} | ${p.runtimeRole.verdict} | ${p.frontierPath.verdict} | ${status(p.correctness, p.latency.deltas.length)}${p.mismatches.length ? ` (${JSON.stringify(p.mismatches)})` : ''} | ${p.verdict} |`);
  return rows.join('\n') + '\n';
}
