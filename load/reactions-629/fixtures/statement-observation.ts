import { readFileSync } from 'node:fs';
import type { Arm } from '../config.ts';
import type { StatementObservation } from '../statement-observer.ts';

export function observation(arm: Arm): StatementObservation {
  const sql = readFileSync(new URL(`statements-${arm.toLowerCase()}.sql`, import.meta.url), 'utf8')
    .replace(/^(?:--[^\n]*\n)+\s*/, '').trim().slice(0, -1).split(';\n\n');
  const roles = { api: 12, refill: 13, purger: 14, owner: 15 };
  return {
    instance: 'test-instance', dbid: 10, observer: 11, roles,
    entries: sql.map((query, i) => ({
      dbid: 10, userid: i >= 9 ? roles.purger : i >= 7 ? roles.refill : roles.api,
      toplevel: true, calls: 1, query,
      queryid: String(-9_223_372_036_854_775_807n + BigInt(i)),
    })),
  };
}
