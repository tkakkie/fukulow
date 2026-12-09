import assert from 'node:assert/strict';
import { firstPosition, pageSize, type Row, type Position } from '../d3r/path.ts';
import { execute, prepare } from './arguments.ts';
import type { Census } from './census.ts';
import { describe } from './census-rules.ts';
import { censusSql } from './census-sql.ts';
import { parseRows, sameRows } from './exactness.ts';
import type { Fixture, FixtureScope } from './fixture.ts';
import { criteria } from './joint-criteria.ts';
import { candidates, type Arm } from './joint-pages.ts';
import { appQuery, withPsql } from './psql.ts';

type Control = {id: string; scope: FixtureScope; tokens: string[]; ranked: string[]; suite: 'A4' | 'census'};
export type JointExactness = Pick<Control, 'id' | 'scope' | 'suite'> & {variant: Arm; ok: boolean;
  diff?: {page: number; actual: Row[]; expected: Row[]}; rows: number[]};

export async function jointExactness(fixture: Fixture, pages: Record<Arm, string>, census: Census,
  record: (entry: JointExactness) => void) {
  await withPsql(fixture, async query => {
    const db = censusSql(query, fixture);
    const controls: Control[] = [...census.queries.map(c => ({...c, suite: 'census' as const}))];
    for (const c of fixture.a4) {
      controls.push({...c, ...describe(await db.normalize(c.raw)), suite: 'A4'});
    }
    for (const {id, scope, tokens, ranked, suite} of controls) {
      const reference = await db.matches(tokens, scope, true);
      if (suite === 'census') {
        assert.equal(reference.count, census.queries.find(c => c.id === id && c.scope === scope)?.matches,
          `Census match count drift: ${id}/${scope}`);
      }
      for (const variant of (suite === 'A4' ? ['V1', 'V0', ...candidates] : ['V1', ...candidates]) as Arm[]) {
        const result: JointExactness = {id, scope, suite, variant, ok: true, rows: []};
        let cursor: Position = firstPosition;
        for (let page = 0; page < criteria.a4.pages; page++) {
          const statement = execute(fixture, scope, tokens, ranked, variant, ranked[0], cursor);
          const actual = parseRows(await appQuery(query, fixture,
            `${prepare(pages[variant], variant)}\n${statement};\nDEALLOCATE diag_page;`));
          const expected = reference.rows.slice(page * pageSize, (page + 1) * pageSize + 1);
          result.rows.push(actual.length);
          if (!sameRows(actual, expected)) {
            result.ok = false;
            result.diff = {page: page + 1, actual, expected};
            break;
          }
          if (actual.length <= pageSize) break;
          const [message, at] = actual[pageSize - 1];
          cursor = [at, message];
        }
        record(result);
        assert.ok(variant !== 'V1' || result.ok, `V1 exactness failure: ${suite}/${id}/${scope}`);
      }
    }
  });
}
