import assert from 'node:assert/strict';
import { firstPosition, pageSize, type Position, type Row } from '../d3r/path.ts';
import { execute, prepare } from './arguments.ts';
import { type Census } from './census.ts';
import { describe } from './census-rules.ts';
import { censusSql } from './census-sql.ts';
import { type Fixture, type FixtureScope } from './fixture.ts';
import { typical } from './plan.ts';
import { appQuery, transaction, withPsql, type Query } from './psql.ts';
import { v4Statement, type V4Availability } from './v4.ts';
import { selectionSql, variants, type Pages, type Variant } from './variants.ts';

export const parseRows = (text: string): Row[] => text ? text.split('\n').map(line => {
  const [id, at, extra] = line.split('\t');
  assert.ok(id && at && extra === undefined, 'Invalid page row');
  return [id, at];
}) : [];
export const sameRows = (a: Row[], b: Row[]) => JSON.stringify(a) === JSON.stringify(b);

async function pageQuery(query: Query, fixture: Fixture, variant: Variant, prep: string, statement: string) {
  if (variant !== 'V4') return appQuery(query, fixture, `${prep}\n${statement};\nDEALLOCATE diag_page;`);
  await query(transaction(fixture, 'none'));
  await v4Statement(query, prep);
  const output = await v4Statement(query, `${statement};`, true);
  await query('DEALLOCATE diag_page;\nCOMMIT;');
  return output;
}

export async function chosen(query: Query, fixture: Fixture, pages: Pages, scope: FixtureScope, tokens: string[],
  ranked: string[], variant: Variant, cursor: Position = firstPosition, oracle = ranked[0]) {
  const output = await pageQuery(query, fixture, variant, prepare(selectionSql(pages, variant), variant),
    execute(fixture, scope, tokens, ranked, variant, oracle, cursor));
  assert.ok(ranked.includes(output), 'Standalone driver did not choose a ranked term');
  return output;
}

export async function v4Feasibility(fixture: Fixture, pages: Pages, census: Census, availability: V4Availability) {
  return (await withPsql(fixture, async query => {
    const checks = [];
    for (const c of census.queries) {
      const v1 = await chosen(query, fixture, pages, c.scope, c.tokens, c.ranked, 'V1');
      const v4 = await availability.attempt(`census ${c.id}/${c.scope}`, () =>
        chosen(query, fixture, pages, c.scope, c.tokens, c.ranked, 'V4'));
      checks.push({id: c.id, scope: c.scope, expected: c.chosen[16384], v1, v4: v4 ?? null, ok: v1 === v4});
    }
    return checks;
  })).result;
}

export type ExactnessRecord = {id: string; scope: FixtureScope; suite: 'A4' | 'census'; variant: Variant;
  verdict: 'OK' | 'DIFF'; page?: number; expected?: Row[]; actual?: Row[]};

export async function exactness(fixture: Fixture, pages: Pages, census: Census, v4: V4Availability,
  record: (entry: ExactnessRecord) => void) {
  const results: ExactnessRecord[] = [];
  const add = (entry: ExactnessRecord) => { results.push(entry); record(entry); };
  await withPsql(fixture, async query => {
    const db = censusSql(query, fixture);
    const controls = [];
    for (const control of fixture.a4) {
      controls.push({...control, ...describe(await db.normalize(control.raw)), suite: 'A4' as const});
    }
    controls.push(...census.queries.map(c => ({...c, suite: 'census' as const})));
    for (const {id, scope, suite, tokens, ranked} of controls) {
      assert.ok(ranked.length > 0, `A4 control ${id} needs a production page query`);
      const reference = await db.matches(tokens, scope, true);
      const first: Row[][] = [];
      for (const variant of ['V1' as const, ...variants.filter(v => v !== 'V1')]) {
        if (suite === 'census' && !typical.some(q => q === id) && !['V1', 'Vf'].includes(variant)) continue;
        if (variant === 'V4' && !v4.eligible) continue;
        let cursor: Position = firstPosition;
        let diff = false;
        let skipped = false;
        for (let i = 0; i < 5; i++) {
          const oracle = variant === 'Vf' ? await chosen(query, fixture, pages, scope, tokens, ranked, 'V1', cursor) : ranked[0];
          const page = () => pageQuery(query, fixture, variant, prepare(pages[variant], variant),
            execute(fixture, scope, tokens, ranked, variant, oracle, cursor));
          const output = variant === 'V4' ? await v4.attempt(`${suite} ${id}/${scope} page ${i + 1}`, page) : await page();
          if (output === undefined) {
            skipped = true;
            break;
          }
          const actual = parseRows(output);
          const expected = variant === 'V1' ? reference.rows.slice(i * pageSize, (i + 1) * pageSize + 1) : first[i];
          if (!sameRows(actual, expected)) {
            add({id, scope, suite, variant, verdict: 'DIFF', page: i + 1, expected, actual});
            if (variant === 'V1') throw new Error(`Product defect: V1 exactness DIFF in ${suite} ${id}/${scope} page ${i + 1}`);
            diff = true;
            break;
          }
          if (variant === 'V1') first.push(actual);
          if (actual.length <= pageSize) break;
          const [message, at] = actual[pageSize - 1];
          cursor = [at, message];
        }
        if (!diff && !skipped) add({id, scope, suite, variant, verdict: 'OK'});
      }
    }
  });
  return results;
}
