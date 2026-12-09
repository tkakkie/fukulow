import { setTimeout as delay } from 'node:timers/promises';
import type { ObserverSql } from './statement-observer.ts';

const show = 'SHOW log_min_duration_statement;';

export function assertStatementLoggingOff(sql: ObserverSql) {
  if (sql(show) !== '-1') throw new Error('Statement duration logging must be off for timed replay');
}

async function reload(sql: ObserverSql, expected: string) {
  if (sql('SELECT pg_reload_conf();') !== 't') throw new Error('PostgreSQL log configuration reload failed');
  const deadline = Date.now() + 5000;
  do {
    if (sql(show) === expected) return;
    await delay(50);
  } while (Date.now() < deadline);
  throw new Error('PostgreSQL did not apply the statement duration logging change');
}

export async function withProtocolLogging<T>(sql: ObserverSql, run: () => Promise<T>) {
  assertStatementLoggingOff(sql);
  try {
    sql('ALTER SYSTEM SET log_min_duration_statement = 0;');
    await reload(sql, '0');
    return await run();
  } finally {
    sql('ALTER SYSTEM RESET log_min_duration_statement;');
    await reload(sql, '-1');
    assertStatementLoggingOff(sql);
  }
}
