import type { judge, judgeLatencies } from './dms-formal-judgment.ts';
import type { productionPoolEvidence } from './dms-formal-pool.ts';
import type { Scenario } from './dms-formal-scenarios.ts';

type ReportDetails = {
  pool: ReturnType<typeof productionPoolEvidence>;
  latencyJudgment: ReturnType<typeof judgeLatencies>;
};

export function renderJudgment(
  judgment: ReturnType<typeof judge>,
  scenario: Scenario,
  details?: ReportDetails | 'reduction-failed',
): string {
  const heading = `${judgment.label} — scenario: ${scenario}`;
  if (details === 'reduction-failed') {
    return heading + '\n\nAcceptance: NOT PASSED; evidence reduction failed. All budgets NOT EVALUATED.\n';
  }

  const acceptance = `Acceptance: ${judgment.acceptance ? 'PASSED' : 'NOT PASSED'}`;
  const budgets = `| Budget | Limit | Observed | Judgment |
|---|---:|---:|---|
${judgment.rows.map(row=>`| ${row.budget} | ${row.limit} | ${row.value ?? 'missing'} | ${row.status} |`).join('\n')}`;
  if (!details) return `${heading}\n\n${acceptance}\n\n${budgets}\n`;

  const { pool, latencyJudgment } = details;
  const poolSummary = `Pool evidence: ${pool.reasons.length?pool.reasons.join('; '):`evaluated from production pool_stats v${pool.version ?? 1}`}

Pool outcome deltas: ${Object.entries(pool.evidence).filter(([key])=>key.startsWith('pool.acquire_')).map(([key,value])=>key+'='+value).join(', ') || 'NOT EVALUATED'}`;
  const latencyTables = `| Organization | Class | Percentile | Samples | Minimum | Limit | Observed | Judgment | Additional measurement |
|---|---|---|---:|---:|---:|---:|---|---|
${latencyJudgment.rows.filter(row=>row.organization!=='browsing').map(row=>`| ${row.organization} | ${row.shape} | ${row.percentile} | ${row.samples} | ${row.minimum} | ${row.limit} | ${row.value ?? 'missing'} | ${row.status} | ${row.reason ?? ''} |`).join('\n')}

${latencyJudgment.mixedPopulationNote}

Separate browsing Organization (core window only): ${latencyJudgment.browsingReasons.join('; ') || 'full mixed load established'}

| Class | Percentile | Samples | Minimum | Limit | Observed | Judgment | Reason |
|---|---|---:|---:|---:|---:|---|---|
${latencyJudgment.browsingRows.map(row=>`| ${row.shape} | ${row.percentile} | ${row.samples} | ${row.minimum} | ${row.limit} | ${row.value ?? 'missing'} | ${row.status} | ${row.reason ?? ''} |`).join('\n')}
`;
  return `${heading}\n\n${acceptance}\n\n${poolSummary}\n\n${budgets}\n\n${latencyTables}`;
}
