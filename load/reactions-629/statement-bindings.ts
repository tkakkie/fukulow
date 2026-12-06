import { config, type Arm, type Surface } from './config.ts';
import type { Bindings } from './statement-bracket.ts';
import type { StatementObservation } from './statement-observer.ts';
import { statementShape, statementSources } from './statement-sources.ts';

const oid = (value: number) => Number.isInteger(value) && value > 0 && value <= 0xffffffff;

// Observer text is evidence of an execution under the intended database, role and query level.
export function bindStatements(arm: Arm, observation: StatementObservation) {
  const { instance, dbid, observer, roles, entries } = observation;
  if (!instance || ![dbid, observer, roles.api, roles.refill, roles.purger].every(oid) ||
      [roles.api, roles.refill, roles.purger].includes(observer) || roles.refill === roles.purger) {
    throw new Error('Invalid statement observer identity or harness roles');
  }
  const bySurface = Object.entries(config.replay.observer.statements).map(([surface, { target, support }]) => {
    const userid = surface === 'shared-refill' ? roles.refill : roles.api;
    const sources = new Map<string, number>([...target, ...support].map(({ sql }) => [sql, userid]));
    for (const source of config.replay.observer.purgerStatements[arm]) sources.set(source, roles.purger);
    const matches = [...sources].map(([source, user]) => {
      const matcher = statementSources[source];
      if (!matcher) throw new Error(`No statement matcher for ${source}`);
      const candidates = entries.filter(entry => entry.dbid === dbid && entry.userid === user &&
        entry.toplevel === true && entry.query !== null && matcher(statementShape(entry.query), arm));
      if (candidates.length !== 1) {
        throw new Error(`${surface}: ${candidates.length === 0 ? 'missing' : 'ambiguous'} observer key for ${source}`);
      }
      const { userid, toplevel, queryid, query, calls } = candidates[0];
      if (!/^-?[1-9]\d*$/.test(queryid) || BigInt.asIntN(64, BigInt(queryid)) !== BigInt(queryid) ||
          !Number.isSafeInteger(calls) || calls <= 0) {
        throw new Error(`Invalid observer entry for ${source}`);
      }
      return { source, key: { dbid, userid, toplevel, queryid }, query };
    });
    if (new Set(matches.map(({ key }) => JSON.stringify(key))).size !== matches.length) {
      throw new Error(`${surface}: multiple sources share an observer key`);
    }
    const bindings: Bindings = Object.fromEntries(matches.map(({ source, key }) => [source, key]));
    return [surface as Surface, { bindings, matches }] as const;
  });
  return { instance, dbid, observer, roles, surfaces: Object.fromEntries(bySurface) as Record<Surface, typeof bySurface[number][1]> };
}
