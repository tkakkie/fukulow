// psql emits one JSON document per EXPLAIN or scalar result.
export function documents(text: string): unknown[] {
  const result: unknown[] = [];
  let start = -1, depth = 0, string = false, escape = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (start < 0) {
      if (/\s/.test(c)) continue;
      if (c !== '[' && c !== '{') throw new Error(`unexpected SQL output: ${text.slice(i, i + 100)}`);
      start = i;
      depth = 1;
      continue;
    }
    if (string) {
      if (escape) escape = false;
      else if (c === '\\') escape = true;
      else if (c === '"') string = false;
      continue;
    }
    if (c === '"') string = true;
    else if (c === '[' || c === '{') depth++;
    else if (c === ']' || c === '}') depth--;
    if (depth === 0) {
      result.push(JSON.parse(text.slice(start, i + 1)));
      start = -1;
    }
  }
  if (start >= 0) throw new Error('incomplete JSON output');
  return result;
}

interface Node {
  'Node Type': string;
  'Relation Name'?: string;
  'CTE Name'?: string;
  'Actual Rows': number;
  'Actual Loops': number;
  'Rows Removed by Filter'?: number;
  'Rows Removed by Join Filter'?: number;
  'Rows Removed by Index Recheck'?: number;
  'Shared Hit Blocks'?: number;
  'Shared Read Blocks'?: number;
  'Temp Read Blocks'?: number;
  'Temp Written Blocks'?: number;
  Plans?: Node[];
}

export interface Plan {
  'Execution Time': number;
  Plan: Node;
  Planning?: { 'Temp Read Blocks'?: number; 'Temp Written Blocks'?: number };
}

export const buffers = (plan: Plan) => (plan.Plan['Shared Hit Blocks'] ?? 0) + (plan.Plan['Shared Read Blocks'] ?? 0);
export type PlanFlag = { kind: 'count-messages' | 'broad-rescan' | 'temp-io'; node: string; detail: string };

export function planFlags(plan: Plan, query: 'counts' | 'projection', topics: number, channels: number): PlanFlag[] {
  const flags: PlanFlag[] = [];
  const inspect = (node: Node, path: string) => {
    const label = `${path} ${node['Node Type']} ${node['Relation Name'] ?? node['CTE Name'] ?? ''}`.trimEnd();
    if (query === 'counts' && node['Relation Name'] === 'messages') {
      flags.push({ kind: 'count-messages', node: label, detail: 'plan references messages' });
    }
    const loops = node['Actual Loops'];
    const visits = loops * (node['Actual Rows'] + (node['Rows Removed by Filter'] ?? 0)
      + (node['Rows Removed by Join Filter'] ?? 0) + (node['Rows Removed by Index Recheck'] ?? 0));
    // Allow point probes and the known counts CTE's one visit per Channel.
    // The absolute floor admits repeated sequential scans of tiny fixtures.
    const scopes = query === 'counts' ? channels : 1;
    const ctePasses = node['CTE Name'] === 'unread_topics' ? scopes : 1;
    const budget = Math.max(32_768, Math.max(51, (topics + 2) * scopes) * ctePasses * 4);
    if ((loops > 1 || node['Node Type'] === 'Materialize') && visits > budget) {
      flags.push({ kind: 'broad-rescan', node: label, detail: `${Math.round(visits)} row visits across ${loops} loops (fixture allowance ${budget})` });
    }
    for (const [i, child] of (node.Plans ?? []).entries()) inspect(child, `${path}.${i}`);
  };
  inspect(plan.Plan, '0');
  // Root buffer counters already include all descendants.
  for (const [node, phase] of [[plan.Plan, 'execution'], [plan.Planning, 'planning']] as const) {
    const read = node?.['Temp Read Blocks'] ?? 0;
    const written = node?.['Temp Written Blocks'] ?? 0;
    if (read || written) flags.push({ kind: 'temp-io', node: phase, detail: `${read} blocks read, ${written} written` });
  }
  return flags;
}
