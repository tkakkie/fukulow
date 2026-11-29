import assert from 'node:assert/strict';
import { denialCases } from './definer.ts';
import { appSessionSettings, hash } from './manifest.ts';
import { queries } from './queries.ts';
import { accepts, denialExpectation, type Evidence } from './d3r/acceptance.ts';
import { actors } from './d3r/path.ts';
import { directRlsExpected, searchTables, verifyRls } from './d3r/rls.ts';

function rlsRecord(unforced?: string) {
  return verifyRls(sql => {
    if (sql.includes('pg_roles')) return 'fukulow_app|f|f\n0\n0';
    if (sql.includes('pg_class')) {
      for (const table of searchTables) assert.ok(sql.includes(`'public.${table}'::regclass`));
      assert.match(sql, /c.relrowsecurity, c.relforcerowsecurity, row_security_active\(c.oid\)/);
      return JSON.stringify(Object.fromEntries(searchTables.map(table => [table, [true, table !== unforced, true]])));
    }
    if (sql.includes('json_object_agg')) return JSON.stringify(appSessionSettings);
    return '0';
  }, appSessionSettings);
}

function backfillRecord(messages: number) {
  const termRows = messages * 4;
  return {durationMs: 1, walBytes: 1000, tableBytes: 2000, termRows, inserted: termRows,
    indexes: {message_search_terms_lookup: 3000, message_search_terms_maintenance: 1000},
    verification: {checked: messages, expectedTermRows: termRows, mismatches: 0, equal: true, durationMs: 1}};
}

function evidence(): Evidence {
  const complete = queries.map(([query]) => ({query, actors: actors.map(actor => {
    const rejection = actor === 6 ? 'organization_unavailable' : accepts(query) ? null : 'search_query_too_short';
    const rows = rejection ? 0 : 1;
    return {actor, actualRows: rows, expectedRows: rows, expectedOlderThan180Days: rows,
      actualHash: hash(''), expectedHash: hash(''), rejection, expectedRejection: rejection, paginationError: undefined, equal: true};
  })}));
  return {valid: true, formal: true, backfill: backfillRecord(1_000_000),
    rounds: [1, 2, 3].map(round => ({round, latencies: queries.map(([query]) => ({
      query, n: 100, p50: 200, p95: accepts(query) ? 500 : 800, p99: 1000,
      ...(accepts(query) ? {} : {outcomes: Array<string>(100).fill('search_query_too_short')}),
    }))})),
    plans: queries.filter(([id]) => accepts(id)).map(([query]) => ({query, searchIndex: true, seqScanMessages: false})),
    denials: {checks: denialCases.flatMap(c => [false, true].map(forced => {
      const {expected, expectedRejection} = denialExpectation(c);
      return {case: c.name, forced, equal: true, found: [...expected], expected, rejection: expectedRejection, expectedRejection,
        paginationError: undefined};
    })), measuredRls: directRlsExpected, plan: {searchIndex: true, seqScanMessages: false, executionMs: 1, explain: []}},
    complete,
    restore: {before: '1000|' + 'a'.repeat(32), after: '1000|' + 'a'.repeat(32), restoreMs: 1,
      termRows: 4000, expectedTermRows: 4000, terms: backfillRecord(1000).verification,
      rls: {settings: rlsRecord(), cleanup: directRlsExpected}, complete},
  };
}

export { backfillRecord, evidence, rlsRecord };
