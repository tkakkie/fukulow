import { firstPosition, pageSize, type Position } from '../d3r/path.ts';
import { execute, prepare } from './arguments.ts';
import { queryAt, type Census } from './census.ts';
import { censusSql } from './census-sql.ts';
import { chosen, parseRows, sameRows } from './exactness.ts';
import type { Fixture } from './fixture.ts';
import type { Measurement } from './measurement.ts';
import type { Cell } from './plan.ts';
import { appQuery, withPsql } from './psql.ts';
import type { Tail } from './stage-s-plan.ts';
import type { Pages } from './variants.ts';

export async function stageSExactness(fixture: Fixture, pages: Pages, census: Census, cells: Cell[], tail: Tail,
  check: Measurement['check']) {
  const queries = new Set(cells.map(cell => queryAt(census, cell.query, cell.scope)));
  await withPsql(fixture, async query => {
    const db = censusSql(query, fixture);
    for (const datum of queries) {
      const {id, scope, tokens, ranked} = datum;
      const reference = await db.matches(tokens, scope, true);
      let cursor: Position = firstPosition;
      for (let page = 0; page < 5; page++) {
        const actual = parseRows(await appQuery(query, fixture,
          `${prepare(pages.V1, 'V1')}\n${execute(fixture, scope, tokens, ranked, 'V1', ranked[0], cursor)};\nDEALLOCATE diag_page;`));
        const expected = reference.rows.slice(page * pageSize, (page + 1) * pageSize + 1);
        check(`V1 exactness S-${tail}/${id}/${scope}/${page + 1}`, sameRows(actual, expected), {expected, actual}, false);
        if (!sameRows(actual, expected)) throw new Error(`Product defect: V1 exactness DIFF S-${tail}/${id}/${scope}/${page + 1}`);
        if (actual.length <= pageSize) break;
        const [message, at] = actual[pageSize - 1];
        cursor = [at, message];
      }
      if (cells.some(cell => cell.variant === 'Vf' && cell.query === id && cell.scope === scope)) {
        datum.chosen[16384] = await chosen(query, fixture, pages, scope, tokens, ranked, 'V1');
      }
    }
  });
}
