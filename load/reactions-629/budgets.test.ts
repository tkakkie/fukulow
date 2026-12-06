import assert from 'node:assert/strict';
import test from 'node:test';
import { config } from './config.ts';
import { judgeBudgets } from './budgets.ts';

const evidence = { timelineP95Ms: 100, timelineReaders: 4, http5xx: 0, maxReactionEventBytes: 2048 };
const creation = { p50: 100, p95: 100, statementsPerPage: 4 };

test('cell a checks both percentiles, statement counts and round trips', () => {
  const steps = Array.from({ length: config.replay.timedRequestsPerBlock }, () => ({ parse: 0, bind: 4, execute: 4, simple: 0 }));
  const compare = { cell: 'a', A: { ...creation, p50: 105, p95: 105 }, B: creation,
    protocolRequests: { A: steps, B: steps } } as const;
  assert.equal(judgeBudgets(compare, evidence).status, 'PASS');
  for (const patch of [{ p50: 105.01 }, { p95: 105.01 }, { statementsPerPage: 3 }]) {
    assert.equal(judgeBudgets({ ...compare, A: { ...compare.A, ...patch } }, evidence).status, 'FAIL');
  }
});

test('cells b, c and f apply their own inclusive p95 ceiling against B', () => {
  for (const [cell, limit] of [['b', 120], ['c', 150], ['f', 110]] as const) {
    const compare = { cell, A: { p95: limit }, B: { p95: 100 } };
    assert.equal(judgeBudgets(compare, evidence).status, 'PASS');
    assert.equal(judgeBudgets({ ...compare, A: { p95: limit + 0.01 } }, evidence).status, 'FAIL');
  }
});

test('cell d compares the endpoints and records the middle point without a budget', () => {
  const compare = {
    cell: 'd', reactors200: { p95: 100, buffersPerPage: 100 },
    reactors2000: { p95: 300, buffersPerPage: 300 }, reactors20000: { p95: 110, buffersPerPage: 110 },
  } as const;
  assert.equal(judgeBudgets(compare, evidence).status, 'PASS');
  assert.equal(judgeBudgets({ ...compare, reactors2000: { p95: NaN, buffersPerPage: 1 } }, evidence).status, 'INVALID');
  for (const patch of [{ p95: 110.01 }, { buffersPerPage: 110.01 }]) {
    assert.equal(judgeBudgets({ ...compare, reactors20000: { ...compare.reactors20000, ...patch } }, evidence).status, 'FAIL');
  }
});

test('cell e uses cell c as its reference, and every cell has the same independent ceilings', () => {
  const cost = { p95: 120, buffersPerPage: 800 };
  const compare = { cell: 'e', hot: cost, distinct: cost } as const;
  assert.equal(judgeBudgets(compare, evidence).status, 'PASS');
  for (const patch of [{ p95: 120.01 }, { buffersPerPage: 800.01 }]) {
    assert.equal(judgeBudgets({ ...compare, hot: { ...cost, ...patch } }, evidence).status, 'FAIL');
  }
  for (const patch of [{ timelineP95Ms: 100.01 }, { http5xx: 1 }, { maxReactionEventBytes: 2049 }]) {
    assert.equal(judgeBudgets(compare, { ...evidence, ...patch }).status, 'FAIL');
  }
  assert.equal(judgeBudgets(compare, { ...evidence, timelineReaders: 3 }).status, 'INVALID');
});

test('relative budgets mark non-positive latency and buffer baselines as missing', () => {
  for (const baseline of [0, -1]) {
    const cost = { p95: 0, buffersPerPage: 0 };
    assert.deepEqual(judgeBudgets({
      cell: 'e', hot: cost, distinct: { p95: baseline, buffersPerPage: baseline },
    }, evidence), { status: 'INVALID', missing: ['p95', 'buffers per page'], failed: [] });
  }
});
