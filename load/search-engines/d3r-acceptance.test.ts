import assert from 'node:assert/strict';
import test from 'node:test';
import { evidence } from './d3r.test.fixtures.ts';
import { denialCases, probe } from './definer.ts';
import { queries } from './queries.ts';
import { channel, org, uuid } from './seed.ts';
import { accepts, completeness, denials, judge, rehearsalComplete, type Evidence } from './d3r/acceptance.ts';
import { planFacts } from './d3r/engine.ts';

test('reference scans full history, requires every token and checks the six frozen Members', async () => {
  const old = '2026-01-01T00:00:00.000000Z';
  const publicId = uuid(1);
  const privateId = uuid(2);
  let state = 'reference';
  let scanned = false;
  const app = async (sql: string) => {
    if (state === 'reference') {
      if (sql.includes('SELECT to_json(normalized)')) return JSON.stringify(sql.includes('開発 API') ? '開発 api' : 'unmatched');
      if (sql.includes('FROM public.messages')) {
        assert.doesNotMatch(sql, /message_search_terms|created_at >=/);
        if (scanned) return '';
        scanned = true;
        return [
          [publicId, channel(1, 0), old, 'api starts before 開発'],
          [privateId, channel(1, 21), old, 'api before 開発'],
          [uuid(3), channel(1, 0), old, 'api only'],
        ].map(row => JSON.stringify(row)).join('\n');
      }
      if (sql === 'COMMIT;') state = 'search';
      return '';
    }
    if (sql.startsWith('BEGIN')) {
      const unavailable = sql.includes(uuid(1106));
      return [org(1), JSON.stringify([[channel(1, 0)], !unavailable]), '"🦉"'].join('\n');
    }
    return '';
  };
  const rows = await completeness(app);
  const space = rows.find(row => row.query === 'space1')!;
  assert.deepEqual(space.actors.map(row => row.expectedRows), [1, 1, 1, 0, 1, 0]);
  assert.deepEqual(space.actors.map(row => row.expectedOlderThan180Days), [1, 1, 1, 0, 1, 0]);
  assert.ok(rows.find(row => row.query === 'scalar')!.actors.every(row => row.equal));
});

test('denials retain every historical case, forced and unforced, and add the older visible control', async () => {
  const app = async (text: string) => {
    if (text.startsWith('BEGIN')) return ['scope', JSON.stringify([[channel(1, 0)], true]), '"denialprobe"'].join('\n');
    if (text.startsWith('EXPLAIN')) return JSON.stringify([{Plan: {'Node Type': 'Index Scan',
      'Index Name': 'message_search_terms_lookup', 'Actual Loops': 1}, 'Execution Time': 1}]);
    return '';
  };
  const result = await denials(app);
  assert.deepEqual(result.checks.map(row => row.case), denialCases.flatMap(row => [row.name, row.name]));
  assert.deepEqual(result.checks.slice(0, 2).map(row => row.forced), [false, true]);
  assert.ok(result.checks[0].expected.includes(probe(4)));
  assert.ok(result.plan.searchIndex);
  assert.equal(planFacts([{Plan: {'Node Type': 'Index Scan', 'Index Name': 'message_search_terms_lookup',
    'Actual Loops': 0}, 'Execution Time': 1}]).searchIndex, false);
});

test('selection lookup alone cannot satisfy the page index gate', () => {
  const lookup = {'Node Type': 'Index Only Scan', 'Index Name': 'message_search_terms_lookup', 'Actual Loops': 1};
  const selection = {'Node Type': 'Limit', 'Subplan Name': 'CTE driving', 'Actual Loops': 1, Plans: [lookup]};
  const facts = (Plans: Parameters<typeof planFacts>[0][0]['Plan'][]) =>
    planFacts([{Plan: {'Node Type': 'Limit', 'Actual Loops': 1, Plans}, 'Execution Time': 1}]);
  assert.equal(facts([selection]).searchIndex, false);
  assert.equal(facts([selection, lookup]).searchIndex, true);
});

test('formal verdict requires complete evidence, including restore and each accepted round', () => {
  assert.equal(judge(evidence()), 'PASS');
  for (const field of ['valid', 'formal'] as const) {
    assert.equal(judge({...evidence(), [field]: false}), 'NOT EVALUATED');
  }
  assert.equal(judge({...evidence(), restore: undefined}), 'NOT EVALUATED');
  const failed = evidence();
  const latency = failed.rounds[2].latencies.find(l => accepts(l.query))!;
  assert.ok('p95' in latency);
  latency.p95 = 501;
  assert.equal(judge(failed), 'FAIL');
  const plan = evidence();
  plan.plans[0].searchIndex = false;
  assert.equal(judge(plan), 'FAIL');
  const incorrectShort = evidence();
  incorrectShort.complete[0].actors[0].rejection = null;
  assert.equal(judge(incorrectShort), 'FAIL');
  const missing = evidence();
  missing.rounds[1].latencies.pop();
  assert.equal(judge(missing), 'NOT EVALUATED');
  const badRestore = evidence();
  badRestore.restore.terms.mismatches = 1;
  assert.equal(judge(badRestore), 'FAIL');
});

test('rehearsal completeness uses the formal checks on one round and never reports a verdict', () => {
  const one = {...evidence(), formal: false, rounds: [evidence().rounds[0]]};
  assert.equal(rehearsalComplete(one), true);
  const failing = {...one, rounds: [structuredClone(one.rounds[0])]};
  const latency = failing.rounds[0].latencies.find(l => accepts(l.query))!;
  assert.ok('p95' in latency);
  latency.p95 = 501;
  assert.equal(rehearsalComplete(failing), true, 'a slow rehearsal is complete, not judged');
  assert.equal(rehearsalComplete({...one, rounds: evidence().rounds}), false);
  const short = {...one, rounds: [structuredClone(one.rounds[0])]};
  short.rounds[0].latencies.pop();
  assert.equal(rehearsalComplete(short), false);
  assert.equal(rehearsalComplete({...one, restore: undefined} as unknown as Evidence), false);
  assert.equal(rehearsalComplete({...one, valid: false}), false);
});

test('a rehearsal with an aborted or under-sampled benchmark is incomplete; a slow full one is complete', () => {
  const one = (): Evidence => ({...evidence(), formal: false, rounds: [structuredClone(evidence().rounds[0])]});
  const slow = one();
  for (const latency of slow.rounds[0].latencies) if ('p95' in latency) latency.p95 = latency.p99 = 5000;
  assert.equal(rehearsalComplete(slow), true);
  const aborted = one();
  const at = aborted.rounds[0].latencies.findIndex(l => l.query === 'ja1-frequent');
  aborted.rounds[0].latencies[at] = {query: 'ja1-frequent', outcomes: [], sqlError: 'ERROR: canceling statement'};
  assert.equal(judge({...aborted, formal: true, rounds: [1, 2, 3].map(round => ({...aborted.rounds[0], round}))}), 'FAIL',
    'the formal judge counts this abort as a FAIL, so the rehearsal must check samples itself');
  assert.equal(rehearsalComplete(aborted), false);
  const acceptedAbort = one();
  const accepted = acceptedAbort.rounds[0].latencies.findIndex(l => accepts(l.query));
  acceptedAbort.rounds[0].latencies[accepted] = {query: acceptedAbort.rounds[0].latencies[accepted].query, outcomes: [],
    sqlError: 'ERROR: canceling statement'};
  assert.equal(rehearsalComplete(acceptedAbort), false);
  const fewer = one();
  const sample = fewer.rounds[0].latencies.find(l => accepts(l.query))!;
  assert.ok('n' in sample);
  sample.n = 99;
  assert.equal(rehearsalComplete(fewer), false);
  const fewerOutcomes = one();
  const rejected = fewerOutcomes.rounds[0].latencies.find(l => !accepts(l.query))!;
  rejected.outcomes!.pop();
  assert.equal(rehearsalComplete(fewerOutcomes), false);
  assert.equal(rehearsalComplete({...one(), rounds: undefined} as unknown as Evidence), false);
});

test('rehearsal completeness requires whole evidence: no pagination error, hole or missing item', () => {
  const one = (): Evidence => ({...evidence(), formal: false, rounds: [structuredClone(evidence().rounds[0])]});
  assert.equal(rehearsalComplete(one()), true);
  const paged = one();
  paged.complete = structuredClone(paged.complete);
  Object.assign(paged.complete[3].actors[0], {paginationError: 'Search repeated a Message or moved its cursor backwards',
    equal: false, actualRows: 0});
  assert.equal(judge({...paged, formal: true, rounds: [1, 2, 3].map(round => ({...paged.rounds[0], round}))}), 'FAIL',
    'the formal judge counts a partial pagination as a FAIL, so the rehearsal must reject it itself');
  assert.equal(rehearsalComplete(paged), false);
  const restorePaged = one();
  restorePaged.restore = {...restorePaged.restore, complete: structuredClone(restorePaged.restore.complete)};
  restorePaged.restore.complete[0].actors[1].paginationError = 'Search exceeded its page limit';
  assert.equal(rehearsalComplete(restorePaged), false);
  const denialPaged = one();
  denialPaged.denials = structuredClone(denialPaged.denials);
  denialPaged.denials.checks[0].paginationError = 'Search rejected a continuation';
  assert.equal(rehearsalComplete(denialPaged), false);
  const hole = one();
  delete (hole.rounds[0].latencies as unknown[])[5];
  assert.equal(hole.rounds[0].latencies.length, queries.length);
  assert.equal(rehearsalComplete(hole), false);
  const planHole = one();
  planHole.plans = [...planHole.plans];
  delete (planHole.plans as unknown[])[0];
  assert.equal(rehearsalComplete(planHole), false);
  const missing = one();
  (missing.denials.checks as unknown[])[0] = undefined;
  assert.equal(rehearsalComplete(missing), false);
});

test('the formal judge treats holes as missing evidence and keeps its verdicts for dense evidence', () => {
  assert.equal(judge(evidence()), 'PASS');
  const formalHole = evidence();
  delete (formalHole.rounds[1].latencies as unknown[])[0];
  assert.equal(judge(formalHole), 'NOT EVALUATED');
  const rowHole = evidence();
  delete (rowHole.complete[0].actors as unknown[])[0];
  assert.equal(judge(rowHole), 'NOT EVALUATED');
  const checkHole = evidence();
  delete (checkHole.denials.checks as unknown[])[0];
  assert.equal(judge(checkHole), 'NOT EVALUATED');
  const fromJson = JSON.parse(JSON.stringify(evidence()));
  assert.equal(judge(fromJson), 'PASS', 'evidence read from evidence.json is always dense');
});

test('the formal verdict checks backfill records, fixture controls and malformed latency evidence', () => {
  for (const field of ['durationMs', 'walBytes', 'tableBytes', 'indexes', 'termRows', 'verification']) {
    const missing = evidence();
    Reflect.deleteProperty(missing.backfill, field);
    assert.equal(judge(missing), 'NOT EVALUATED', field);
  }
  const previousSchema = evidence();
  Object.assign(previousSchema.backfill.indexes, {message_search_terms_maintenance: 1000});
  assert.equal(judge(previousSchema), 'NOT EVALUATED');
  const partial = evidence();
  partial.backfill.verification.checked--;
  assert.equal(judge(partial), 'NOT EVALUATED');
  const mismatched = evidence();
  mismatched.backfill.verification.mismatches++;
  assert.equal(judge(mismatched), 'NOT EVALUATED');
  for (const latencies of [undefined, null, {}, 'missing']) {
    const malformed = evidence();
    Reflect.set(malformed.rounds[0], 'latencies', latencies);
    assert.equal(judge(malformed), 'NOT EVALUATED');
  }
  const wrongControl = evidence();
  assert.ok(wrongControl.denials.checks[0].expected.length > 0);
  wrongControl.denials.checks[0].found = [];
  assert.equal(judge(wrongControl), 'FAIL');
  wrongControl.denials.checks[0].expected = [];
  assert.equal(judge(wrongControl), 'NOT EVALUATED');
  const wrongRejection = evidence();
  const deactivated = wrongRejection.denials.checks.find(check => check.expectedRejection === 'organization_unavailable')!;
  deactivated.rejection = null;
  assert.equal(judge(wrongRejection), 'FAIL');
  deactivated.expectedRejection = null;
  assert.equal(judge(wrongRejection), 'NOT EVALUATED');
});

test('the formal judge treats a hole in short-query outcomes as missing, as after a JSON round trip', () => {
  const short = evidence();
  const i = queries.findIndex(([id]) => !accepts(id));
  const sample = short.rounds[0].latencies[i];
  assert.ok(sample.outcomes);
  delete (sample.outcomes as unknown[])[50];
  assert.equal(sample.outcomes.length, 100);
  assert.equal(judge(short), 'NOT EVALUATED');
  assert.equal(judge(JSON.parse(JSON.stringify(short))), 'NOT EVALUATED');
  assert.equal(judge(evidence()), 'PASS');
});
