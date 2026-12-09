import { planFacts, type Explain, type ExplainNode } from './explain.ts';
import { hasAbsence, type Arm } from './joint-pages.ts';

const lookup = 'message_search_terms_lookup';
const isAlias = (node: ExplainNode, alias: string) => new RegExp(`^${alias}(?:_\\d+)?$`).test(node.Alias ?? '');
const term = (node: ExplainNode) => node['Relation Name'] === 'message_search_terms';
const message = (node: ExplainNode) => node['Relation Name'] === 'messages';
const isAbsence = (node: ExplainNode) => isAlias(node, 'absence_term');
const isProbe = (node: ExplainNode) => isAlias(node, 'o');
const children = (node: ExplainNode) => node.Plans ?? [];
const branch = (node: ExplainNode, side: string) => children(node).find(child => child['Parent Relationship'] === side);
const has = (node: ExplainNode, predicate: (n: ExplainNode) => boolean): boolean =>
  predicate(node) || children(node).some(child => has(child, predicate));
const outerLoop = (node?: ExplainNode): ExplainNode | undefined => node?.['Node Type'] === 'Nested Loop' ? node
  : node?.['Node Type'] === 'Result' ? outerLoop(branch(node, 'Outer')) : undefined;

function orderedInput(node?: ExplainNode): ExplainNode | undefined {
  if (!node) return;
  if (node['Node Type'] === 'Sort' || node['Node Type'] === 'Incremental Sort') {
    const keys = node['Sort Key'] ?? [];
    if (keys.length === 2 && /\.created_at DESC$/.test(keys[0]) && /\.message_id DESC$/.test(keys[1]) &&
        !has(node, n => term(n) || message(n))) return node;
    return;
  }
  if (['Nested Loop', 'Result'].includes(node['Node Type'])) return orderedInput(branch(node, 'Outer'));
}

export function jointShape(explain: Explain, arm: Arm, shouldSkip: boolean, omittedCount: number, scopeSize: number,
  singleton = false) {
  const facts = planFacts(explain);
  const errors: string[] = [];
  let absenceSeeks = 0;
  let absenceNodes = 0;
  let scopes = 0;
  let orderedRows = 0;
  let orderedProbes = 0;
  let orderedLimit = 0;
  function visit(node: ExplainNode, parents: ExplainNode[]) {
    const loops = node['Actual Loops'];
    const name = node['Subplan Name'];
    const cond = node['Index Cond'] ?? '';
    if (singleton && loops > 0 && node['Node Type'] === 'Function Scan' &&
        (isAlias(node, 'candidate') || isAlias(node, 'count_scope'))) {
      errors.push('single-gram Search executed the count arm');
    }
    if (term(node)) {
      if (node['Index Name'] !== lookup || !/\$1\b/.test(cond) || !/channel_id\s*=/.test(cond) || !/\bterm\s*=/.test(cond)) {
        errors.push(`unparameterized term lookup: ${node.Alias} (${cond})`);
      }
      if (isProbe(node)) {
        if (!/created_at\s*=/.test(cond) || !/message_id\s*=/.test(cond)) errors.push('unparameterized gram probe');
        if (parents.some(p => p['Subplan Name'] === 'CTE ordered_page')) orderedProbes += loops;
      } else {
        const limit = parents.findLastIndex(parent => parent['Node Type'] === 'Limit');
        const scope = isAbsence(node) ? 'absence_scope' : /count_scope/.test(cond) ? 'count_scope' : 'scope';
        if (!/\$5\b/.test(cond) || !/\$6\b/.test(cond) ||
            limit < 0 || !parents.slice(0, limit).some(p => {
              const outer = branch(p, 'Outer');
              return !!outer && branch(p, 'Inner') === parents[parents.indexOf(p) + 1] &&
                has(outer, n => n['Node Type'] === 'Function Scan' && isAlias(n, scope));
            })) errors.push(`missing parameterized per-scope limit: ${node.Alias}`);
        if (isAbsence(node) && parents.slice(limit + 1).some(p => p['Node Type'].includes('Sort'))) {
          errors.push('absence lookup sorts before its per-scope limit');
        }
        if (scope === 'scope') scopes++;
      }
    }
    if (message(node) && (node['Node Type'].includes('Seq Scan') || loops > 0 && !node['Index Name'])) {
      errors.push('unindexed Message read');
    }
    if (isAbsence(node)) {
      absenceNodes++;
      absenceSeeks += loops;
    }
    if (shouldSkip && loops > 0 && ((term(node) && !isAbsence(node)) || message(node) ||
        node['Node Type'] === 'Function Scan' && ['candidate', 'count_scope', 'scope', 'other'].some(a => isAlias(node, a)) ||
        ['candidates', 'bounded_page', 'ordered_page', 'unordered_page'].includes(node['CTE Name'] ?? ''))) {
      errors.push(`executed downstream of absence: ${node.Alias}`);
    }
    if (arm === 'Full' && name === 'CTE ordered_page') {
      orderedLimit++;
      const consumer = outerLoop(branch(node, 'Outer'));
      const consumerOuter = consumer && outerLoop(branch(consumer, 'Outer'));
      const body = consumer && branch(consumer, 'Inner');
      const probe = consumerOuter && branch(consumerOuter, 'Inner');
      const sorted = node['Node Type'] === 'Limit' && orderedInput(consumer);
      if (!sorted || !body || !has(body, message) || !probe || !has(probe, isProbe)) {
        errors.push('ordered probes or body verification can run ahead of the page limit');
      } else {
        orderedRows = Math.round(sorted['Actual Rows'] * sorted['Actual Loops']);
      }
    }
    children(node).forEach(child => visit(child, [...parents, node]));
  }
  visit(explain.Plan, []);
  if (singleton && facts.counters.selection !== 0) errors.push('single-gram Search counted driving tuples');
  if (scopes !== 2) errors.push('missing candidate or fallback lookup');
  if (arm === 'Full' && orderedLimit !== 1) errors.push('missing ordered page branch');
  if (shouldSkip && explain.Plan['Actual Rows'] !== 0) errors.push('absence miss returned page rows');
  if (hasAbsence(arm) && (absenceNodes !== 1 || absenceSeeks > omittedCount * scopeSize ||
      (omittedCount === 0 ? absenceSeeks !== 0 : absenceSeeks === 0))) {
    errors.push('absence seek count does not match the omitted set');
  }
  return {errors, counters: {...facts.counters, absenceSeeks}, orderedRows, orderedProbes};
}
