import assert from 'node:assert/strict';
import type { Counters } from './fixture.ts';

export type ExplainNode = {
  'Node Type': string; 'Index Name'?: string; 'Index Cond'?: string; 'Relation Name'?: string; Alias?: string;
  'Subplan Name'?: string; 'Parent Relationship'?: string; 'CTE Name'?: string; 'Actual Total Time'?: number;
  'Sort Key'?: string[];
  'Actual Rows': number; 'Actual Loops': number; 'Rows Removed by Filter'?: number;
  'Heap Fetches'?: number; 'Shared Hit Blocks'?: number; 'Shared Read Blocks'?: number;
  'I/O Read Time'?: number; 'Shared I/O Read Time'?: number; Plans?: ExplainNode[];
};
type SharedBuffers = Pick<ExplainNode, 'Shared Hit Blocks' | 'Shared Read Blocks'>;
export type Explain = {Plan: ExplainNode; Planning?: SharedBuffers; 'Execution Time': number; 'Planning Time': number};

export function relationScanBuffers(node: ExplainNode, relation: string): {read: number; hit: number} | null {
  const matches = node['Relation Name'] === relation && node['Node Type'].endsWith('Scan');
  const blocks = matches
    ? {read: node['Shared Read Blocks'] ?? 0, hit: node['Shared Hit Blocks'] ?? 0} : {read: 0, hit: 0};
  let found = matches;
  for (const child of node.Plans ?? []) {
    if (matches) {
      // Bitmap index buffers belong to the heap scan. Attached plans are attributed separately.
      const relationship = child['Parent Relationship'];
      if (relationship !== 'InitPlan' && relationship !== 'SubPlan') continue;
      blocks.read -= child['Shared Read Blocks'] ?? 0;
      blocks.hit -= child['Shared Hit Blocks'] ?? 0;
    }
    const scan = relationScanBuffers(child, relation);
    if (!scan) continue;
    blocks.read += scan.read;
    blocks.hit += scan.hit;
    found = true;
  }
  return found ? blocks : null;
}
export type Component = 'selection' | 'probeList' | 'driving' | 'probes' | 'messages' | 'rest';
const lookup = 'message_search_terms_lookup';
const ms = (node: ExplainNode) => node['Actual Total Time'] === undefined ? null :
  node['Actual Total Time'] * node['Actual Loops'];
const readMs = (node: ExplainNode) => node['Shared I/O Read Time'] ?? node['I/O Read Time'] ?? 0;

export function readExplain(text: string): Explain {
  const result = JSON.parse(text) as Explain[];
  assert.ok(result.length === 1 && result[0].Plan && Number.isFinite(result[0]['Execution Time']), 'Invalid EXPLAIN JSON');
  return result[0];
}

export function planFacts(explain: Explain, standalone = false) {
  const nodes: {path: string; type: string; component: Component; fallback: boolean; inclusiveMs: number | null;
    exclusiveMs: number | null; rows: number; loops: number; heapFetches: number; hits: number; reads: number;
    readMs: number; alias: string | null; index: string | null; indexCond: string | null; subplan: string | null}[] = [];
  const components: Record<Component, number> = {selection: 0, probeList: 0, driving: 0, probes: 0, messages: 0, rest: 0};
  const counters: Counters = {selection: 0, driving: 0, probes: 0, visits: 0};
  let fallbackMs = 0;
  let generic = true;
  let drives = 0;
  let perScopeLimit = true;
  let seq = false;
  let messageIndex = false;
  let exactSelectionLimit = false;
  let selectionScanRows = 0;
  function visit(node: ExplainNode, path: string, inherited: Component, fallback: boolean, parents: ExplainNode[]) {
    const type = node['Node Type'];
    const subplan = node['Subplan Name'] ?? '';
    const alias = node.Alias;
    const children = node.Plans ?? [];
    const loops = node['Actual Loops'];
    assert.ok(Number.isSafeInteger(loops) && Number.isFinite(node['Actual Rows']),
      `JSON EXPLAIN node is missing actual counters at ${path}`);
    const rows = Math.round(node['Actual Rows'] * loops);
    const index = node['Index Name'] ?? '';
    const selection = standalone || inherited === 'selection' || ['CTE driving', 'CTE ranked', 'CTE running'].includes(subplan);
    const termIndex = index === lookup && type === 'Index Only Scan' && !/^absence_term(?:_\d+)?$/.test(alias ?? '');
    const message = node['Relation Name'] === 'messages' && type === 'Index Scan';
    const component: Component = selection ? 'selection'
      : subplan === 'CTE other_terms' || inherited === 'probeList' ? 'probeList'
      : termIndex ? /^o(?:_\d+)?$/.test(alias ?? '') ? 'probes' : 'driving'
      : message || inherited === 'messages' ? 'messages' : 'rest';
    const inclusiveMs = ms(node);
    // PostgreSQL rounds per-loop node times, so a small residual may be negative.
    const exclusiveMs = inclusiveMs === null ? null : inclusiveMs - children.reduce((sum, child) => sum + (ms(child) ?? 0), 0);
    components[component] += exclusiveMs ?? 0;
    if (fallback) fallbackMs += exclusiveMs ?? 0;
    nodes.push({path, type, component, fallback, inclusiveMs, exclusiveMs, rows, loops,
      heapFetches: node['Heap Fetches'] ?? 0, hits: node['Shared Hit Blocks'] ?? 0,
      reads: node['Shared Read Blocks'] ?? 0, readMs: readMs(node), alias: alias ?? null,
      index: index || null, indexCond: node['Index Cond'] ?? null, subplan: subplan || null});
    if (component === 'selection' && type === 'Limit' && parents.at(-1)?.['Node Type'] === 'Aggregate') {
      counters.selection += rows;
      exactSelectionLimit = true;
    }
    if (component === 'selection' && termIndex) selectionScanRows += rows;
    if (subplan === 'CTE candidates') counters.driving += rows;
    if (component === 'driving' && fallback) counters.driving += rows + Math.round((node['Rows Removed by Filter'] ?? 0) * loops);
    if (component === 'probes') counters.probes += loops;
    if (message) counters.visits += loops;
    if (type.includes('Seq Scan')) seq = true;
    messageIndex ||= message;
    if (component === 'driving') {
      drives++;
      generic &&= /\$1\b/.test(node['Index Cond'] ?? '') && /\$[256]\b/.test(node['Index Cond'] ?? '');
      const limitIndex = parents.findLastIndex(parent => parent['Node Type'] === 'Limit');
      perScopeLimit &&= limitIndex > 0 && parents.slice(0, limitIndex).some(parent =>
        (parent.Plans ?? []).some(child => child['Node Type'] === 'Function Scan' && /^scope(?:_\d+)?$/.test(child.Alias ?? '')));
    }
    const branches = children.filter(child => child['Parent Relationship'] === 'Member');
    // The page's UNION ALL has bounded_page on its left; the other Append nodes
    // belong to rewrites within selection, or have no fallback branch.
    const containsBounded = (n: ExplainNode): boolean => n['CTE Name'] === 'bounded_page' ||
      (n.Plans ?? []).some(child => child['Parent Relationship'] !== 'InitPlan' && containsBounded(child));
    const fallbackBranch = (!selection && type === 'Append' && branches.length === 2 && containsBounded(branches[0]))
      ? branches[1] : undefined;
    children.forEach((child, i) => visit(child, `${path}.${i}`, component,
      fallback || child === fallbackBranch, [...parents, node]));
  }
  visit(explain.Plan, '0', 'rest', false, []);
  if (!exactSelectionLimit) counters.selection = selectionScanRows;
  return {nodes, components, fallbackMs, counters, generic: drives >= 2 && generic,
    eligibleShape: drives >= 2 && generic && !seq && perScopeLimit && messageIndex,
    sharedReads: explain.Plan['Shared Read Blocks'] ?? 0, ioReadMs: readMs(explain.Plan),
    executionMs: explain['Execution Time'], planningMs: explain['Planning Time']};
}
