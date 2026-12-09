import { firstPosition, pageSize, type Position } from '../d3r/path.ts';
import { literal } from '../seed.ts';
import { scopeArray, sqlArray, type Fixture, type FixtureScope } from './fixture.ts';
import { parameterTypes, type Variant } from './variants.ts';

type PageVariant = Variant | 'V2+absence' | 'Full';
export const prepare = (sql: string, variant: PageVariant) => `PREPARE diag_page(${parameterTypes(variant)}) AS\n${sql}`;

export function execute(fixture: Fixture, scope: FixtureScope, tokens: string[], ranked: string[], variant: PageVariant,
  oracle = ranked[0], cursor: Position = firstPosition) {
  const driver = variant === 'V0' ? literal(ranked[0]) : sqlArray(variant === 'Vf' ? [oracle] : ranked);
  const args = [literal(fixture.organization), scopeArray(fixture, scope), driver, sqlArray(tokens),
    ...cursor.map(literal), pageSize];
  return `EXECUTE diag_page(${args.join(',')})`;
}
