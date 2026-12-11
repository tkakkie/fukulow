import { fail, inconclusive, pass } from './paired-gates.ts';
import { planFlags, type Plan, type PlanFlag } from './plans.ts';

type Node = Plan['Plan'] & {
  'Subplan Name'?: string;
  'Index Cond'?: string;
  'Recheck Cond'?: string;
  Filter?: string;
};

function nodes(node: Node): Node[] {
  return [node, ...(node.Plans ?? []).flatMap(nodes)];
}

const fixtureOrgId = '5a445d71-0ae2-4cd2-7606-2b0c84850838'; // md5('org')::uuid
const organizationKey = new RegExp(`\\borganization_id\\s*=\\s*(?:\\$1\\b|'${fixtureOrgId}'::uuid)`);

export function cPlanFlags(plan: Plan, query: 'counts' | 'projection', topics: number, channels: number, pageLimit: number) {
  const flags = planFlags(plan, query, topics, channels);
  const all = nodes(plan.Plan);
  const positions = all.find(n => n['Subplan Name'] === 'CTE page_positions');
  const bounded = new Set(positions ? nodes(positions) : []);
  const inPage = bounded.size > 0 && [...bounded].some(n => n['Node Type'] === 'Limit' && n['Actual Rows'] <= pageLimit);
  for (const n of all) {
    const name = n['Relation Name'] ?? '';
    const snapshot = name === 'unread_snapshot_own' || name === 'unread_snapshot_totals';
    const position = name === 'topic_read_positions' || name === 'channel_read_positions';
    const add = (detail: string) => flags.push({ kind: 'broad-rescan', node: `${n['Node Type']} ${name}`, detail } satisfies PlanFlag);
    if (name === 'unread_snapshots') add('read plan references the snapshot header');
    if (query === 'projection' && (position || snapshot)) {
      const rows = n['Actual Rows'] + (n['Rows Removed by Filter'] ?? 0) + (n['Rows Removed by Index Recheck'] ?? 0);
      if (!inPage || !bounded.has(n) || n['Actual Loops'] > pageLimit || n['Actual Loops'] * rows > pageLimit) {
        add('position scan exceeds bounded page work');
      }
    }
    if ((position || snapshot) && n['Actual Loops'] > 0 && n['Node Type'] !== 'Bitmap Index Scan' &&
        !organizationKey.test([n['Index Cond'], n['Recheck Cond'], n.Filter].join(' '))) {
      add('position or snapshot scan lacks the fixture Organization key');
    }
    if (snapshot && n['Actual Loops'] > 0 && n['Node Type'] !== 'Bitmap Index Scan') {
      const keys = ['organization_id', 'channel_id', 'frontier', 'snapshot_id', 'topic_id'];
      if (name === 'unread_snapshot_own') keys.push('member_id');
      const cond = n['Index Cond'] ?? n['Recheck Cond'] ?? '';
      if (!keys.every(key => new RegExp(`\\b${key}\\s*=`).test(cond))) add('snapshot lookup lacks full-key equality');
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
