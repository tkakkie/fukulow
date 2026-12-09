import { pointId, type CPoint } from './c-fixture.ts';
import { compareOracles, planGate, type Arm } from './c-gates.ts';
import { plansPerCell, type planTrial } from './c-plan-trial.ts';
import { cReadCells } from './c-reads.ts';
import type { Plan, PlanFlag } from './plans.ts';

type Trial = Pick<Awaited<ReturnType<typeof planTrial>>, 'reads' | 'oracle' | 'relations'>;
export const planLabel = 'PLAN REHEARSAL / NOT EVIDENCE';
const cellId = ({ stage, cell, mode }: Trial['reads'][number]) => `${stage}/${cell}/${mode}`;

type Node = Plan['Plan'] & { 'Index Name'?: string; 'Subplan Name'?: string };
function summarizeNodes(node: Node, path = '0'): object[] {
  return [{ path, type: node['Node Type'], relation: node['Relation Name'], index: node['Index Name'],
    cte: node['CTE Name'], subplan: node['Subplan Name'], actualRows: node['Actual Rows'], loops: node['Actual Loops'],
    rowsRemovedByFilter: node['Rows Removed by Filter'], rowsRemovedByJoinFilter: node['Rows Removed by Join Filter'],
    rowsRemovedByIndexRecheck: node['Rows Removed by Index Recheck'] },
  ...(node.Plans ?? []).flatMap((child, index) => summarizeNodes(child, `${path}.${index}`))];
}

function onlyFlags(flags: PlanFlag[], other: PlanFlag[]) {
  return flags.filter(f => !other.some(g => f.kind === g.kind && f.node === g.node && f.detail === g.detail));
}

export function planPoint(point: CPoint, order: [Arm, Arm], trials: Record<Arm, Trial>) {
  // Lifecycle uses a separate timed trial. Compare every oracle from the read trial.
  const oracleDifferences = compareOracles({ ...point, lifecycle: false }, trials.eager.oracle, trials.c.oracle);
  const reads = { eager: new Map(trials.eager.reads.map(r => [cellId(r), r])), c: new Map(trials.c.reads.map(r => [cellId(r), r])) };
  const cells = cReadCells(point).map(id => {
    const eagerRead = reads.eager.get(id);
    const cRead = reads.c.get(id);
    if (!eagerRead || !cRead) throw new Error(`missing matched plan cell ${id}`);
    const { stage, cell, mode } = eagerRead;
    const arm = (name: Arm, read: Trial['reads'][number]) => ({ flags: read.flags, planStatus: planGate(read.flags).verdict,
      relations: trials[name].relations[stage], planNodes: read.plans.map(([plan]) => summarizeNodes(plan.Plan)) });
    const eager = arm('eager', eagerRead);
    const c = arm('c', cRead);
    const sections = [`${stage}/parents`, `${stage}/topic-positions`, `${stage}/${cell}`];
    return { stage, cell, mode, eager, c, cOnlyFlags: onlyFlags(c.flags, eager.flags), eagerOnlyFlags: onlyFlags(eager.flags, c.flags),
      oracleDifferences: oracleDifferences.filter(section => sections.includes(section)) };
  });
  return { order, oracleDifferences, cells };
}

function planSummary(records: Record<string, ReturnType<typeof planPoint>>) {
  return Object.fromEntries(Object.entries(records).map(([id, record]) => [id, {
    cells: record.cells.length,
    eagerFailingCells: record.cells.filter(cell => cell.eager.planStatus === 'fail').length,
    cFailingCells: record.cells.filter(cell => cell.c.planStatus === 'fail').length,
    cOnlyFlags: record.cells.reduce((sum, cell) => sum + cell.cOnlyFlags.length, 0),
    eagerOnlyFlags: record.cells.reduce((sum, cell) => sum + cell.eagerOnlyFlags.length, 0),
  }]));
}

export function planReport(points: CPoint[], records: Record<string, ReturnType<typeof planPoint>>, complete: boolean) {
  return { label: planLabel, complete, points, pairsPerPoint: 1, plansPerCell, warmupsPerCell: 1, records, summary: planSummary(records) };
}

export function planSummaryTable(points: CPoint[], summary: ReturnType<typeof planSummary>) {
  const lines = ['| Point | Cells per arm | Eager failing | C failing | C-only flags | Eager-only flags |',
    '|---|---:|---:|---:|---:|---:|'];
  const total = [0, 0, 0, 0, 0];
  for (const point of points) {
    const id = pointId(point);
    const counts = Object.values(summary[id]);
    counts.forEach((count, index) => { total[index] += count; });
    lines.push(`| ${id} | ${counts.join(' | ')} |`);
  }
  return [...lines, `| Total | ${total.join(' | ')} |`].join('\n');
}
