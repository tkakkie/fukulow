import assert from 'node:assert/strict';
import test from 'node:test';
import type { Sample } from './blocks.ts';
import type { Census } from './census.ts';
import { planFacts } from './explain.ts';
import { assertCensusParity, frozenCensus, matchesR6Visibility } from './joint-fixture.ts';
import { jointCold, observeJoint, type JointBlock } from './joint-observations.ts';
import { jointCells } from './joint-plan.ts';
import { stableVisibility } from './validity.ts';

const cell = jointCells.find(c => c.query === 'T1' && c.variant === 'V1')!;
const census: Census = {sampleSize: 1, facts: {messages: 1, channels: 224}, mQualified: 1, empty: [], queries: [
  {id: 'T1', scope: 224, tokens: ['api'], grams: ['api'], ranked: ['api'],
    counts: {api: 1}, saturated: 0, matches: 1, chosen: {16384: 'api'}},
]};
const s = {read: 0, hit: 0};
const stats = {sharedRead: 100, termHeap: s, termIndex: s, messageHeap: s, messageIndexes: s};
const production = (): Sample => ({outcome: 'completed', ms: 100, wallMs: 100, stats: structuredClone(stats)});
function diagnostic(reads = 100, io = 1): Sample {
  const explain = {Plan: {'Node Type': 'Result', 'Actual Rows': 1, 'Actual Loops': 1,
    'Shared Read Blocks': reads, 'Shared I/O Read Time': io}, 'Execution Time': 10, 'Planning Time': 1};
  return {...production(), explain, facts: planFacts(explain)};
}
function entries(): JointBlock[] {
  return Array.from({length: 3}, (_, offset) => (['P', 'T'] as const).map((block, j) => {
    const tick = `2026-12-07T10:00:${10 + offset * 2 + j}.123456+00:00`;
    return {cell: {...cell}, cycle: offset + 1, block,
      proof: {restarted: true, dropped: true, untouched: true, postmaster: tick.replace('T', ' ').replace(/:00$/, '')},
      data: {postmaster: tick, prepared: {generic: block === 'P' ? 7 : 5, custom: 0},
        production: block === 'P' ? Array.from({length: 4}, production) : [],
        cold: block === 'T' ? diagnostic() : undefined, warmOn: block === 'T' ? diagnostic() : undefined,
        warmOff: Array.from({length: 3}, () => diagnostic()), selection: undefined}};
  })).flat();
}
const verify = (records: JointBlock[], expected: Parameters<typeof observeJoint>[2] = {}) =>
  observeJoint(records, census, expected, [cell]);

test('joint run demands an unused restarted session after a successful cache drop', () => {
  const {proof, data} = entries()[0];
  assert.ok(jointCold(proof, data.postmaster));
  for (const field of ['restarted', 'dropped', 'untouched'] as const) assert.ok(!jointCold({...proof, [field]: false}, data.postmaster));
  assert.ok(!jointCold({...proof, untouched: undefined}, data.postmaster));
  assert.ok(!jointCold(proof, data.postmaster.replace('123456', '123457')));
  assert.ok(!jointCold(proof, 'invalid'));
  const duplicate = entries();
  duplicate[1].data.postmaster = duplicate[0].data.postmaster;
  duplicate[1].proof = duplicate[0].proof;
  assert.match(verify(duplicate).errors.join('\n'), /Failed cold proof/);
});

test('cold reads must be positive in three samples per block, at least half the median, with tracked time', () => {
  const fixture = entries();
  fixture[0].data.production[0].stats.sharedRead = 50;
  fixture[1].data.cold = diagnostic(50);
  assert.deepEqual(verify(fixture).errors, []);
  fixture[0].data.production[0].stats.sharedRead = 49;
  fixture[1].data.cold = diagnostic(49, 0);
  const errors = verify(fixture).errors.join('\n');
  assert.match(errors, /T1-224-V1\/P \[49,100,100\]/);
  assert.match(errors, /T1-224-V1\/T \[49,100,100\]/);
  assert.match(errors, /Missing cold read time/);
  fixture[0].data.production[0].stats.sharedRead = 0;
  assert.match(verify(fixture).errors.join('\n'), /\[0,100,100\]/);
});

test('missing blocks, duplicate blocks, sparse samples and malformed timeouts invalidate the run', () => {
  const records = entries();
  assert.deepEqual(verify(records).errors, []);
  for (const incorrect of [records.slice(1), [...records, records[0]], [...records.slice(1), records[1]]]) {
    assert.match(verify(incorrect).errors[0], /duplicate block/);
  }
  records[0].data.warmOff.length = 2;
  assert.match(verify(records).errors[0], /sample slot/);
  records[0].data.warmOff.length = 3;
  assert.match(verify(records).errors[0], /sample slot/);
  const samples = entries();
  samples[0].data.production[2] = {...production(), outcome: 'search_timeout'};
  samples[0].data.warmOff[1] = {...production(), outcome: 'search_timeout'};
  samples[1].data.cold = {...production(), outcome: '> 60 s', ms: null, guardElapsedMs: 60001};
  const partial = verify(samples);
  assert.deepEqual(partial.errors, []);
  assert.equal(partial.timings['T1-224-V1'].production[2].censored, true);
  assert.equal(partial.timings['T1-224-V1'].warm[1].censored, true);
  assert.equal(partial.cells[0].a3, 'NOT DECIDABLE');
  samples[0].data.production[2].ms = null;
  assert.match(verify(samples).errors[0], /sample slot/);
  samples[0].data.production[2] = production();
  samples[0].data.warmOff[1].explain = diagnostic().explain;
  assert.match(verify(samples).errors[0], /sample slot/);
});

test('off-quartet warm D3 records the diagnostic guard elapsed lower bound', () => {
  const records = entries();
  const other = {...cell, query: 'T3' as const, scope: 1 as const, p1394: false};
  const fixture = {...census, queries: census.queries.map(c => ({...c, id: other.query, scope: other.scope}))};
  for (const r of records) {
    r.cell = other;
    if (r.block === 'P') {
      r.data.warmOff = [];
      r.data.prepared.generic = 4;
    }
  }
  records[1].data.warmOff[2] = {...production(), outcome: '> 60 s', ms: null, guardElapsedMs: 60001, wallMs: 60333};
  const result = observeJoint(records, fixture, {}, [other]);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.timings['T3-1-V1'].warm[2], {ms: 60001, censored: true});
});

test('a V1 guard timeout keeps completed plans available for counter and fingerprint checks', () => {
  const records = entries();
  const historical = {'T1-224-V1': {selection: 0, driving: 0, probes: 0, visits: 0}};
  records[1].data.cold = {...production(), outcome: '> 60 s', ms: null, guardElapsedMs: 60001};
  const censored = verify(records, historical);
  assert.deepEqual(censored.errors, []);
  assert.equal(censored.cells[0].a3, 'NOT DECIDABLE');
  assert.equal(censored.cells[0].fingerprint, 'PASS');

  Object.assign(records[1].data.warmOn!.explain!.Plan, {'Subplan Name': 'CTE candidates'});
  const drift = verify(records, historical);
  assert.equal(drift.cells[0].a3, 'FAIL');
  assert.match(drift.errors.join('\n'), /Historical fingerprint drift.*T1-224-V1/);
});

test('a historical fingerprint is unresolved when all plans are censored', () => {
  const records = entries();
  for (const {block, data} of records) {
    const timeout: Sample = block === 'T' ? {...production(), outcome: '> 60 s', ms: null, guardElapsedMs: 60001}
      : {...production(), outcome: 'search_timeout', ms: 2001};
    data.warmOff = data.warmOff.map(() => timeout);
    if (block === 'T') data.cold = data.warmOn = timeout;
  }
  const result = verify(records, {'T1-224-V1': {selection: 0, driving: 0, probes: 0, visits: 0}});
  assert.deepEqual(result.errors, []);
  assert.equal(result.cells[0].fingerprint, 'NOT DECIDABLE');
  assert.equal(result.cells[0].planCheck, 'NOT DECIDABLE');
});

test('census bytes, plan mode, fingerprints, visibility, vacuum and reset drift are rejected', () => {
  assert.throws(() => frozenCensus(Buffer.from('{}'), 'fixture'), /Census differs/);
  const records = entries();
  const historical = {'T1-224-V1': {selection: 0, driving: 0, probes: 0, visits: 0}};
  assert.deepEqual(verify(records, historical).errors, []);
  assert.match(verify(records, {'T1-224-V1': {...historical['T1-224-V1'], visits: 1}}).errors[0], /fingerprint drift/);
  records[0].data.prepared = {generic: 6, custom: 1};
  assert.match(verify(records).errors[0], /plan drift/);
  const r6 = {pages: 1855115, allVisible: 1797224, vacuum: 2, autovacuum: 0, statsReset: null};
  assert.ok(matchesR6Visibility(r6));
  assert.ok(!matchesR6Visibility({...r6, allVisible: r6.allVisible - 1856}));
  const base = {...r6, pages: 1000, allVisible: 999};
  assert.ok(stableVisibility(base, {...base, allVisible: 998}));
  assert.ok(!stableVisibility(base, {...base, allVisible: 997}));
  assert.ok(!stableVisibility(base, {...base, statsReset: 'reset'}));
  assert.ok(!stableVisibility(base, {...base, vacuum: 3}));
  assert.ok(!stableVisibility(base, {...base, autovacuum: 1}));
});

test('live census parity rejects changes to gram counts, the winner or the match count', () => {
  const [query] = census.queries;
  assert.doesNotThrow(() => assertCensusParity(query, {api: 1}, 'api', 1));
  assert.throws(() => assertCensusParity(query, {api: 2}, 'api', 1), /Census gram counts drift/);
  assert.throws(() => assertCensusParity(query, {api: 1}, '開発', 1), /Census driver drift/);
  assert.throws(() => assertCensusParity(query, {api: 1}, 'api', 0), /Census match count drift/);
});

test('A3 compares separately counted absence seeks across cycles and modes', () => {
  const records = entries();
  const absenceCell = {...cell, variant: 'V2+absence' as const};
  for (const record of records) record.cell = absenceCell;
  const plan = records[1].data.cold!.explain!.Plan;
  Object.assign(plan, {'Node Type': 'Index Only Scan', 'Index Name': 'message_search_terms_lookup',
    'Relation Name': 'message_search_terms', Alias: 'absence_term'});
  const observed = observeJoint(records, census, {}, [absenceCell]);
  assert.equal(observed.cells[0].a3, 'FAIL');
  const sample = observed.cells[0].observed.find(s => s.block === 'T' && s.cycle === 1 && s.position === 0)!;
  assert.deepEqual(sample.counters, {absenceSeeks: 1, driving: 0, selection: 0, probes: 0, visits: 0});
});
