import { fail, inconclusive, pass } from './paired-gates.ts';
import { planFlags, type Plan, type PlanFlag } from './plans.ts';
import { planNodes, rowVisits, tempIo } from './c-plan-review.ts';

type Node = Plan['Plan'] & {
  'Subplan Name'?: string;
  'Index Cond'?: string;
  'Recheck Cond'?: string;
  Filter?: string;
};

const fixtureOrgId = '5a445d71-0ae2-4cd2-7606-2b0c84850838'; // md5('org')::uuid
const organizationKey = new RegExp(`\\borganization_id\\s*=\\s*(?:\\$1\\b|'${fixtureOrgId}'::uuid)`);

export function cPlanFlags(plan: Plan, query: 'counts' | 'projection', topics: number, channels: number, pageLimit: number) {
  const flags = planFlags(plan, query, topics, channels);
  const all: Node[] = planNodes(plan.Plan);
  const positions = all.find(n => n['Subplan Name'] === 'CTE page_positions');
  const bounded = new Set(positions ? planNodes(positions) : []);
  let input = positions;
  while (input && input['Node Type'] !== 'Limit') {
    const children: (Node & { 'Parent Relationship'?: string })[] = input.Plans ?? [];
    input = children.find(child => child['Parent Relationship'] === 'Outer') ??
      children.find(child => !['InitPlan', 'SubPlan'].includes(child['Parent Relationship'] ?? ''));
  }
  const inPage = input?.['Node Type'] === 'Limit' && input['Actual Loops'] === 1 && rowVisits(input) <= pageLimit;
  const beforeLimit = new Set(inPage && input ? planNodes(input) : []);
  if (tempIo(plan) && !flags.some(f => f.kind === 'temp-io')) {
    flags.push({ kind: 'temp-io', node: 'execution', detail: 'temporary I/O on a descendant' });
  }
  for (const n of all) {
    const name = n['Relation Name'] ?? '';
    const snapshot = name === 'unread_snapshot_own' || name === 'unread_snapshot_totals';
    const position = name === 'topic_read_positions' || name === 'channel_read_positions';
    const add = (detail: string) => flags.push({ kind: 'broad-rescan', node: `${n['Node Type']} ${name}`, detail } satisfies PlanFlag);
    if (name === 'unread_snapshots') add('read plan references the snapshot header');
    if (!n['Actual Loops']) continue;
    if (query === 'projection' && (position || snapshot)) {
      const bitmap = n['Node Type'] === 'Bitmap Heap Scan' ? n.Plans ?? [] : [];
      if (!inPage || !bounded.has(n) || beforeLimit.has(n) || n['Actual Loops'] > pageLimit || rowVisits(n) > pageLimit ||
          bitmap.some(child => planNodes(child).some(probe => rowVisits(probe) > pageLimit))) {
        add('position scan exceeds bounded page work');
      }
    }
    const conjunctive = (qual?: string) => qual && !/\b(?:OR|NOT)\b/i.test(qual);
    if ((position || snapshot) && n['Node Type'] !== 'Bitmap Index Scan' &&
        ![n['Index Cond'], n['Recheck Cond'], n.Filter].some(qual => conjunctive(qual) && organizationKey.test(qual!))) {
      add('position or snapshot scan lacks the fixture Organization key');
    }
    if (snapshot && n['Node Type'] !== 'Bitmap Index Scan') {
      const keys = ['organization_id', 'channel_id', 'frontier', 'snapshot_id', 'topic_id'];
      if (name === 'unread_snapshot_own') keys.push('member_id');
      const cond = n['Index Cond'] ?? n['Recheck Cond'] ?? '';
      if (!conjunctive(cond) || !keys.every(key => new RegExp(`\\b${key}\\s*=\\s*(?!ANY\\b|ALL\\b)\\S`, 'i').test(cond))) {
        add('snapshot lookup lacks full-key equality');
      }
      if (n['Actual Loops'] > (query === 'counts' ? topics * channels : pageLimit)) {
        add('snapshot lookup repeats beyond the scoped Topic budget');
      }
    }
  }
  return flags;
}

export function planGate(flags: PlanFlag[]) {
  return flags.some(f => f.kind !== 'temp-io') ? fail('read plan exceeded a structural limit')
    : flags.length ? inconclusive('temporary I/O requires plan review') : pass('no plan flags');
}
