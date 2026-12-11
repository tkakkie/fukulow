import type { Plan } from './plans.ts';

export type PlanNode = Plan['Plan'] & {
  'Plan Rows'?: number;
  'Parent Relationship'?: string;
  'Subplan Name'?: string;
  'Index Name'?: string;
  Alias?: string;
  'Sort Method'?: string;
  'Sort Space Type'?: string;
  'Sort Space Used'?: number;
  'Hash Batches'?: number;
  'HashAgg Batches'?: number;
  'Disk Usage'?: number;
  'Workers'?: PlanNode[];
  'Full-sort Groups'?: SortGroups;
  'Pre-sorted Groups'?: SortGroups;
};
type SortGroups = {
  'Sort Methods Used'?: string[];
  'Sort Space Memory'?: { 'Peak Sort Space Used': number };
  'Sort Space Disk'?: { 'Peak Sort Space Used': number };
};

export const rowVisits = (n: PlanNode) => n['Actual Loops'] * (n['Actual Rows'] +
  (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Join Filter'] ?? 0) +
  (n['Rows Removed by Index Recheck'] ?? 0));

export function planNodes(node: PlanNode): PlanNode[] {
  return [node, ...(node.Plans ?? []).flatMap(planNodes)];
}

export function requireAnalyzedPlan(plan: Plan | undefined, context: string) {
  if (!plan?.Plan || !Number.isFinite(plan['Execution Time']) || plan['Execution Time'] < 0 ||
      planNodes(plan.Plan).some(n => typeof n['Node Type'] !== 'string' ||
        ![n['Actual Rows'], n['Actual Loops'], n['Plan Rows']].every(v => typeof v === 'number' && Number.isFinite(v) && v >= 0))) {
    throw new Error(`missing or invalid analyzed plan for ${context}`);
  }
  return plan;
}

export const plannerDefaultsSql = `SELECT coalesce(json_agg(name ORDER BY name), '[]') FROM pg_settings
WHERE name LIKE 'enable_%' AND setting <> boot_val;`;

export function requirePlannerDefaults(result: string) {
  const settings = JSON.parse(result);
  if (!Array.isArray(settings) || settings.length) throw new Error(`nondefault planner switches: ${result}`);
}

interface Finding {
  kind: string;
  node: string;
  work: number;
  severity: number;
}

function findings(plan: Plan): Finding[] {
  const result: Finding[] = [];
  const walk = (n: PlanNode, subplan = '') => {
    const scope = n['Subplan Name']?.replace(/^(InitPlan|SubPlan) \d+.*$/, '$1') ?? subplan;
    const relations = planNodes(n).flatMap(child => child['Relation Name'] ? [child['Relation Name']] : []).sort();
    const node = [scope, n['Node Type'], n['Relation Name'] ?? n['CTE Name'] ?? relations.join(','), n.Alias].filter(Boolean).join(' ');
    const work = Math.max(rowVisits(n), ...(n.Plans ?? []).map(rowVisits));
    const add = (kind: string, severity = 0) => result.push({ kind, node, work, severity });
    if (n['Actual Loops'] > 0) {
      const type = n['Node Type'];
      if (type === 'Seq Scan') add('sequential scan');
      if (type === 'Materialize' || n['Subplan Name']?.startsWith('CTE ')) add('materialization');
      const workers = [n, ...(n.Workers ?? [])];
      const groups = workers.flatMap(w => [w['Full-sort Groups'], w['Pre-sorted Groups']]);
      const disk = Math.max(...workers.map(w => Math.max(w['Disk Usage'] ?? 0,
        w['Sort Space Type'] === 'Disk' ? w['Sort Space Used'] ?? 1 : 0)),
      ...groups.map(g => g?.['Sort Space Disk']?.['Peak Sort Space Used'] ?? 0));
      if (type === 'Sort' || type === 'Incremental Sort') add('sort', Math.max(disk, ...workers.map(w => w['Sort Space Used'] ?? 0),
        ...groups.map(g => g?.['Sort Space Memory']?.['Peak Sort Space Used'] ?? 0)));
      const batches = Math.max(...workers.map(w => Math.max(w['Hash Batches'] ?? 1, w['HashAgg Batches'] ?? 1)));
      if (batches > 1) add('hash batching', batches);
      if (disk || workers.some(w => w['Sort Method']?.startsWith('external')) ||
          groups.some(g => g?.['Sort Methods Used']?.some(method => method.startsWith('external')))) add('spill', disk);
      const actual = n['Actual Rows'];
      const estimate = n['Plan Rows'];
      if (estimate !== undefined && rowVisits(n) >= 100) {
        const ratio = actual === estimate ? 1 : Math.max(actual, estimate) / Math.min(actual, estimate);
        if (ratio >= 10) add('row estimate', ratio);
      }
    }
    for (const child of n.Plans ?? []) walk(child, scope);
  };
  walk(plan.Plan);
  return result;
}

export function comparePlans(eager: Plan | undefined, candidate: Plan) {
  const previous = eager ? findings(eager) : [];
  const current = findings(candidate);
  const matched = new Map<number, number>();
  const match = (index: number, seen: Set<number>): boolean => {
    const finding = current[index];
    return previous.some((old, i) => {
      if (seen.has(i) || old.kind !== finding.kind || old.node !== finding.node ||
          old.work < finding.work || old.severity < finding.severity) return false;
      seen.add(i);
      // Identical node labels can repeat. Reassign a compatible earlier node
      // before treating a changed traversal order as new work.
      const assigned = matched.get(i);
      if (assigned !== undefined && !match(assigned, seen)) return false;
      matched.set(i, index);
      return true;
    });
  };
  return current.flatMap((finding, index) => match(index, new Set()) ? [] :
    [{ ...finding, severity: Number.isFinite(finding.severity) ? finding.severity : 'infinite' }]);
}

export function tempIo(plan: Plan) {
  return [...planNodes(plan.Plan), plan.Planning].some(n => (n?.['Temp Read Blocks'] ?? 0) > 0 ||
    (n?.['Temp Written Blocks'] ?? 0) > 0);
}
