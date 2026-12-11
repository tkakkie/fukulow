import { readFileSync } from 'node:fs';
import type { Arm } from './config.ts';
import { purgerStatements, statements } from './statements.ts';

// The fixtures contain the SQL emitted by the pinned Rust sources, in probe order.
export function statementSources(arm: Arm): ReadonlyMap<string, string> {
  const queries = readFileSync(new URL(`fixtures/statements-${arm.toLowerCase()}.sql`, import.meta.url), 'utf8')
    .replace(/^(?:--[^\n]*\n)+\s*/, '').trim().slice(0, -1).split(';\n\n');
  const sources = [...new Set(Object.values(statements).flatMap(({ target, support }) =>
    [...target, ...support].map(({ sql }) => sql)))];
  sources.push(...purgerStatements[arm]);
  if (queries.length !== sources.length) throw new Error(`Invalid canonical SQL fixture for arm ${arm}`);
  return new Map(sources.map((source, index) => [source, queries[index]]));
}

// Tokenize the syntax used by the pinned statements. Keep quoted text and operators intact.
const tokens = (sql: string) => sql.trim().replace(/;$/, '').match(
  /--[^\r\n]*|'(?:[^']|'')*'|"(?:[^"]|"")*"|\$[1-9]\d*|[a-z_][a-z_\d$]*|\d+(?:\.\d+)?|[~!@#%^&|`?+*/<>=:-]+|[^\s]/gi,
)?.filter(token => !token.startsWith('--')) ?? [];
const parameter = /^\$[1-9]\d*$/;
const literal = /^(?:'|\d|(?:true|false|null)$)/i;
const collapsedList = '/*, ... */';
const literalLists = /\bIN\s*\(\s*('(?:[^']|'')*')(?:\s*,\s*'(?:[^']|'')*')+\s*\)/g;

export function matchesStatement(canonical: string, observed: string): boolean {
  // When PostgreSQL 18 collapses an IN list it also numbers each bind occurrence separately.
  const collapsed = observed.includes(collapsedList);
  const expected = tokens(collapsed
    ? canonical.replace(literalLists, (_, first) => `IN (${first} ${collapsedList})`)
    : canonical);
  const actual = tokens(observed);
  if (expected.length !== actual.length) return false;

  // Each replaced literal occupies a fresh parameter. Preserve bind reuse when reported.
  const parameters = new Map<string, string>();
  const assigned = new Set<string>();
  return expected.every((token, index) => {
    const value = actual[index];
    const binding = parameter.test(token);
    if (!binding && token === value) return true;
    if (!parameter.test(value) || (!binding && !literal.test(token))) return false;
    const repeatedBind = binding && !collapsed;
    const previous = repeatedBind ? parameters.get(token) : undefined;
    if (previous !== undefined) return previous === value;
    if (assigned.has(value)) return false;
    if (repeatedBind) parameters.set(token, value);
    assigned.add(value);
    return true;
  });
}

// pg_stat_statements uses the SQL PREPARE text as the representative for the
// executed SELECT when the refill client uses SQL-level PREPARE/EXECUTE.
export function matchesRefillStatement(canonical: string, observed: string): boolean {
  const prepared = /^PREPARE (?:refill|recipients) \([^()]+\) AS ([\s\S]+)$/i.exec(observed);
  return matchesStatement(canonical, prepared?.[1] ?? observed);
}
