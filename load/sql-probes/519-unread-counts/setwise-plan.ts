// DIAGNOSTIC / NOT EVIDENCE — summarize PostgreSQL's instrumented executor tree.
import { nearestRank } from '../../harness-core/nearest-rank.ts';

type PlanNode = {
  'Node Type': string;
  'Parent Relationship'?: string;
  'Subplan Name'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  'CTE Name'?: string;
  Alias?: string;
  Output?: string[];
  Plans?: PlanNode[];
  'Actual Total Time': number;
  'Actual Loops': number;
  [key: string]: unknown;
};
export type Explain = { Plan: PlanNode; 'Execution Time': number; 'Planning Time'?: number };
const bufferKeys = ['Shared Hit', 'Shared Read', 'Shared Dirtied', 'Shared Written',
  'Local Hit', 'Local Read', 'Local Dirtied', 'Local Written', 'Temp Read', 'Temp Written'] as const;
const total = (node: PlanNode) => node['Actual Total Time'] * node['Actual Loops'];

export function percentiles(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  return { median, p95: nearestRank(sorted, 0.95)! };
}

type Bucket = 'Channel laterals' | 'Topic aggregation' | 'Mention ranges' | 'Unread Topic candidates' | 'Other';
type Sample = { path: string; description: string; bucket: Bucket; rlsExpressionFields: string[];
  exclusiveMs: number; loops: number; inclusiveBuffers: Record<string, number> };

function findNode(node: PlanNode, predicate: (child: PlanNode) => boolean): PlanNode | undefined {
  if (predicate(node)) return node;
  for (const child of node.Plans ?? []) {
    const match = findNode(child, predicate);
    if (match) return match;
  }
}

const materializedTopics = (node: PlanNode) => node['Subplan Name'] === 'CTE unread_topics';
const topicScan = (node: PlanNode) => node['CTE Name'] === 'unread_topics';
const mentionScan = (node: PlanNode) => node['Relation Name'] === 'message_mentions';
function topicScans(node: PlanNode): number {
  return Number(topicScan(node)) + (node.Plans ?? []).reduce((count, child) => count + topicScans(child), 0);
}

function nodes(node: PlanNode, topicProducerMs: number, parent = '', bucket: Bucket = 'Other', index = 0): Sample[] {
  const description = [node['Node Type'], node['Parent Relationship'], node['Subplan Name'],
    node['Relation Name'], node['Index Name'], node['CTE Name'], node.Alias].filter(Boolean).join(' / ');
  const path = `${parent}/${index + 1} ${description}`;
  const children = node.Plans ?? [];
  const alias = node.Alias;
  const aggregate = node['Node Type'] === 'Aggregate';
  // VERBOSE exposes the main CASE even when EXPLAIN omits the lateral's SQL alias.
  if (materializedTopics(node)) bucket = 'Unread Topic candidates';
  else if (alias === 'main' || node['Node Type'] === 'Result' &&
    node.Output?.some(expression => expression.startsWith('CASE WHEN') && expression.includes('p.read_ordinal')))
    bucket = 'Channel laterals';
  else if (alias === 'tc' || alias === 'topic' || topicScan(node) || aggregate && findNode(node, topicScan))
    bucket = 'Topic aggregation';
  if (mentionScan(node) || aggregate && node.Output?.includes('count(*)') && findNode(node, mentionScan))
    bucket = 'Mention ranges';
  const quals = Object.entries(node).flatMap(([key, value]) =>
    typeof value === 'string' && /fukulow_current_org\(|current_setting\('fukulow\.organization_id'/.test(value)
      ? [key] : []);
  // EXPLAIN lists the producer as an InitPlan, but its time is included in the CTE Scan.
  const childrenMs = children.reduce((sum, child) => sum +
    (topicProducerMs && materializedTopics(child) ? 0 : total(child)), 0);
  const sample = {
    path, description, bucket, rlsExpressionFields: quals,
    exclusiveMs: total(node) - childrenMs - (topicScan(node) ? topicProducerMs : 0),
    loops: node['Actual Loops'],
    inclusiveBuffers: Object.fromEntries(bufferKeys.map(key => [key, Number(node[`${key} Blocks`] ?? 0)])),
  };
  return [sample, ...children.flatMap((child, i) => nodes(child, topicProducerMs, path, bucket, i))];
}

export function summarizePlans(plans: Explain[]) {
  const perRun = plans.map(({ Plan }) => {
    const producer = findNode(Plan, materializedTopics);
    return nodes(Plan, producer && topicScans(Plan) === 1 ? total(producer) : 0);
  });
  const byPath = new Map<string, Sample[]>();
  const buckets = new Set<Bucket>();
  for (const row of perRun.flat()) {
    const group = byPath.get(row.path);
    if (group) group.push(row);
    else byPath.set(row.path, [row]);
    buckets.add(row.bucket);
  }
  const comparisons = [...byPath.values()].map(rows => ({
    path: rows[0].path, description: rows[0].description, bucket: rows[0].bucket,
    runs: rows.length, exclusiveMs: percentiles(rows.map(row => row.exclusiveMs)),
    loops: percentiles(rows.map(row => row.loops)),
    rlsExpressionFields: [...new Set(rows.flatMap(row => row.rlsExpressionFields))],
    inclusiveBuffers: Object.fromEntries(bufferKeys.map(key => [key, percentiles(rows.map(row => row.inclusiveBuffers[key]))])),
  })).sort((a, b) => b.exclusiveMs.median - a.exclusiveMs.median);
  return {
    executionMs: percentiles(plans.map(plan => plan['Execution Time'])),
    rlsHostingNodesMs: percentiles(perRun.map(run => run.filter(row => row.rlsExpressionFields.length)
      .reduce((sum, row) => sum + row.exclusiveMs, 0))),
    buckets: [...buckets].map(bucket => ({
      bucket, exclusiveMs: percentiles(perRun.map(run => run.reduce((sum, row) => sum + (row.bucket === bucket ? row.exclusiveMs : 0), 0))),
    })),
    nodes: comparisons,
  };
}
