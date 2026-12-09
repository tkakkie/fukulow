import assert from 'node:assert/strict';
import { execute, prepare, transaction, type Sql } from './search-engine.ts';
import { firstPosition } from './product-search.ts';
import { db, queries, sessionOverrides } from './design.ts';
import { SessionError, withSession } from './session.ts';

const diagnosticTimeout = sessionOverrides.warmupDiagnosticTransaction.statement_timeout;
const explain = 'EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, FORMAT JSON)';
const metrics = ['Shared Hit Blocks', 'Shared Read Blocks', 'Shared Dirtied Blocks',
  'Heap Fetches', 'Actual Rows', 'Actual Loops'] as const;
type PlanFacts = {'Node Type': string} & Partial<Record<typeof metrics[number], number>>;
export type WarmupPlan = {query: string; nodes: PlanFacts[]} |
  {query: string; status: 'timeout' | 'error'};

export function extractPlan(raw: string): PlanFacts[] {
  const parsed: unknown = JSON.parse(raw);
  assert.ok(Array.isArray(parsed) && parsed.length === 1, 'Missing diagnostic plan');
  const nodes: PlanFacts[] = [];
  const visit = (node: Record<string, unknown>) => {
    const type = node?.['Node Type'];
    assert.ok(typeof type === 'string' && type.length > 0, 'Missing diagnostic node type');
    const facts: PlanFacts = {'Node Type': type};
    for (const metric of metrics) {
      const value = node[metric];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) facts[metric] = value;
    }
    nodes.push(facts);
    if (Array.isArray(node.Plans)) node.Plans.forEach(visit);
  };
  visit(parsed[0]?.Plan);
  return nodes;
}

export async function firstPagePlan(sql: Sql, page: string, raw: string) {
  await sql(prepare(page));
  const tx = await transaction(sql, [1, 2], raw);
  const result = await sql(`SET LOCAL statement_timeout = '${diagnosticTimeout}';\n${explain} ${execute(tx, firstPosition)}`);
  await sql('COMMIT;');
  return extractPlan(result);
}

export async function withWarmupPlans<T>(measure: () => Promise<T>, diagnose: (raw: string, query: string) => Promise<PlanFacts[]>,
  records: WarmupPlan[]) {
  try {
    return await measure();
  } finally {
    for (const [query, raw] of queries) {
      try {
        records.push({query, nodes: await diagnose(raw, query)});
      } catch (error) {
        const timeout = error instanceof SessionError && error.diagnostic.reason === 'statement_timeout';
        records.push({query, status: timeout ? 'timeout' : 'error'});
      }
    }
  }
}

export const warmupPlan = (container: string, stage: string, page: string, raw: string, query: string) =>
  withSession(container, db, true, `${stage}: warm-up diagnostic ${query}`, sql => firstPagePlan(sql, page, raw));
