import { config, type Arm, type Surface } from './config.ts';
import { matchesRefillStatement, matchesStatement, statementSources } from './statement-sources.ts';
import type { StatementObservation } from './statement-observer.ts';

export function observedPageCalls(arm: Arm, surface: Surface, pages: number, before: StatementObservation, after: StatementObservation) {
  if (before.instance !== after.instance || before.dbid !== after.dbid) throw new Error('Calibration observer changed instances');
  const userid = surface === 'shared-refill' ? after.roles.refill : after.roles.api;
  const sources = statementSources(arm);
  const matches = surface === 'shared-refill' ? matchesRefillStatement : matchesStatement;
  const { target, support } = config.replay.observer.statements[surface];
  const calls = [...target, ...support].map(({ sql, callsPerPage }) => {
    const canonical = sources.get(sql)!;
    const find = (observation: StatementObservation) => observation.entries.filter(entry =>
      entry.dbid === after.dbid && entry.userid === userid && entry.toplevel &&
      entry.query !== null && matches(canonical, entry.query));
    const previous = find(before), current = find(after);
    const expected = pages * callsPerPage;
    const key = current.length === 1 ? current[0].queryid : null;
    const actual = key && previous.length <= 1 && (!previous.length || previous[0].queryid === key)
      ? current[0].calls - (previous[0]?.calls ?? 0) : null;
    return { sql, expected, actual, key, matches: actual === expected };
  });
  return calls;
}
