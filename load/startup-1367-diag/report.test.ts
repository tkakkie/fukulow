import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Attribution } from './db.ts';
import { endpoints, rehearsalCell, type Endpoint } from './plan.ts';
import type { RequestSample, Sample } from './replay.ts';
import { markdown, report } from './report.ts';
import { summarizeStatements, type Statement } from './statements.ts';

function sample(overrides: Partial<Sample>, times: number[]): Sample {
  const row = { arm: 'Aprime', route: 'root', target: 'caddy', mode: 'parallel', drain: 'fast', round: 20,
    warmup: false, ...overrides } satisfies Omit<Sample, 'requests'>;
  const requests: RequestSample[] = (row.mode === 'parallel' || row.mode === 'serial'
    ? endpoints(row.arm) : [row.mode as Endpoint]).map((endpoint, i) => ({
    endpoint, start: 0, headers: times[i], end: times[i] + 1, bytes: 10,
    proxy: row.target === 'direct' ? undefined : {
      path: endpoint, method: 'GET', upgrade: false, startAt: 0, headersAt: times[i], bodyEndAt: times[i],
      upstreamMs: times[i], endAt: times[i], proxyMs: times[i], status: 200, outcome: 'response', error: null,
    },
  }));
  return { ...row, requests };
}

function batch(includeRoot = true, route: 'root' | 'channel' = 'root'): Attribution {
  const statement = (query: string, calls: number, ms: number): Statement => ({
    query, queryid: query, calls, total_exec_time: ms * calls, mean_exec_time: ms, rows: calls,
    shared_blk_read_time: 0, shared_blk_write_time: 0,
  });
  const statements = [
    statement('SELECT s.account_id, s.id FROM account_sessions s', 1, 1),
    statement('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY', 2, 1),
    statement('ROLLBACK', 2, 1),
    statement('COMMIT', 1, 1),
    statement("SELECT set_config('tenant', $1, true)", 2, 1),
  ];
  if (includeRoot) statements.push(statement(route === 'root'
    ? 'WITH fukulow_context AS MATERIALIZED (SELECT $1) SELECT c.id FROM (SELECT $2) u LEFT JOIN channels c ON true'
    : 'WITH fukulow_context AS MATERIALIZED (SELECT $1) SELECT visible FROM (SELECT 1) v', 1, 4));
  return {
    arm: 'Aprime', route, endpoint: 'T', samples: 1, timing: [], idleStatements: [],
    databaseTransactions: {
      observed: { commits: 1, rollbacks: 2 }, observedPerRequest: { commits: 1, rollbacks: 2 },
      idle: { commits: 0, rollbacks: 0 },
    },
    ...summarizeStatements(statements, 1),
  };
}

function rootFast(data: ReturnType<typeof report>, basis: 'retained' | 'upper' = 'retained') {
  const estimate = data.estimates.find((row) => row.route === 'root' && row.drain === 'fast' && row.basis === basis);
  assert.ok(estimate);
  return estimate;
}

test('counterfactual caps each replay saving at T upstream time before p50 and reports gap', () => {
  const estimate = rootFast(report([
    sample({ arm: 'A' }, [4, 6]),
    sample({ arm: 'A', round: 21 }, [5, 7]),
    sample({}, [8, 8, 2]),
    sample({ round: 21 }, [6, 6, 10]),
  ], [batch()]));
  assert.equal(estimate.savingMs, 7);
  assert.equal(estimate.savings?.upperBoundMs, 7);
  assert.deepEqual(estimate.replay, {
    a: 10, aprime: 18, bound: 13, estimated: 15, gap: 2, pairedN: 2, aN: 2, aprimeN: 2, estimatedN: 2,
  });
  const historical = rehearsalCell('root', 'fast');
  assert.equal(estimate.rehearsal.estimated, historical.aprime - 7);
  assert.equal(estimate.rehearsal.gap, historical.aprime - 7 - (historical.a + 3));
});

test('residual subtracts attributed executor time from the scored isolated direct mean', () => {
  const data = report([
    sample({ target: 'direct', mode: 'T' }, [16]),
    sample({ target: 'direct', mode: 'T', round: 21 }, [20]),
    sample({ target: 'direct', mode: 'T', round: 19, warmup: true }, [99]),
    sample({ target: 'direct' }, [1, 1, 50]),
    sample({ mode: 'T' }, [75]),
  ], [batch()]);
  assert.equal(data.attribution[0].directMeanTtfbMs, 18);
  assert.equal(data.attribution[0].residualMs, 6);
  assert.match(markdown(data), /\| 18\.000 \| 6\.000 \|/);
  assert.equal(report([], [batch()]).attribution[0].residualMs, null);
});

test('partial run reports matched rounds and the counts behind independent replay medians', () => {
  const data = report([
    sample({ arm: 'A', round: 21 }, [3, 7]),
    sample({}, [2, 3, 9]),
    sample({ round: 21 }, [2, 3, 11]),
    sample({ round: 19, warmup: true }, [1, 1, 1]),
    sample({ arm: 'A', round: 19, warmup: true }, [1, 1]),
    sample({ mode: 'T' }, [5]),
    sample({ mode: 'T', round: 22 }, [6]),
    sample({ mode: 'serial', round: 21 }, [2, 3, 7]),
    sample({ drain: 'paced', round: 21 }, [2, 3, 11]),
    sample({ drain: 'paced', round: 22 }, [2, 3, 12]),
  ], []);
  const md = markdown(data);
  assert.match(md, /\| Aprime \| root \| caddy \| fast \| T \| 1 \| 4\.000 \/ 4\.000 \|/);
  assert.match(md, /\| Aprime \| root \| caddy \| 1 \| 4\.000 \/ 4\.000 \|/);
  assert.match(md, /\| Aprime \| root \| caddy \| parallel \| T \| 1 \| 1\.000 \/ 1\.000 \|/);
  assert.match(md, /\| root \| fast \| guarantee-preserving \| 1 \| 1 \/ 2 \/ 0 \|/);
  assert.match(md, /\| root \| paced \| theoretical upper bound \| 0 \| 0 \/ 2 \/ 0 \|/);
  assert.equal(rootFast(data).replay.aprime, 14);
  assert.deepEqual(data.attribution, []);
});

test('missing Root pre-barrier SQL leaves both adjusted estimates and gaps blank', () => {
  const data = report([sample({ arm: 'A' }, [3, 7]), sample({}, [2, 3, 9])], [batch(false)]);
  const { savings, replay, rehearsal } = rootFast(data);
  assert.equal(savings?.preBarrierMs, null);
  assert.equal(savings?.retainedMs, null);
  assert.equal(savings?.upperBoundMs, null);
  assert.equal(replay.estimated, null);
  assert.equal(replay.gap, null);
  assert.equal(rehearsal.estimated, null);
  assert.equal(rehearsal.gap, null);
  assert.match(markdown(data), /\| — \| 10\.000 \/ 14\.000 \| 13\.000 \| — \/ — \| .* \| — \/ — \|/);
});

test('Channel estimates keep the guarantee-preserving saving apart from the upper bound', () => {
  const data = report([
    sample({ arm: 'A', route: 'channel' }, [4, 6]),
    sample({ route: 'channel' }, [8, 8, 20]),
  ], [batch(true, 'channel')]);
  const row = (basis: string) => {
    const found = data.estimates.find((r) => r.route === 'channel' && r.drain === 'fast' && r.basis === basis);
    assert.ok(found);
    return found;
  };
  const retained = row('retained');
  const upper = row('upper');
  assert.equal(retained.savingMs, 7);
  assert.equal(upper.savingMs, 11);
  assert.equal(retained.replay.estimated, 29);
  assert.equal(upper.replay.estimated, 25);
  assert.equal(retained.replay.gap, 29 - 13);
  assert.equal(upper.replay.gap, 25 - 13);
  const historical = rehearsalCell('channel', 'fast');
  assert.equal(retained.rehearsal.estimated, Math.max(0, historical.aprime - 7));
  assert.equal(upper.rehearsal.estimated, Math.max(0, historical.aprime - 11));
  const md = markdown(data);
  assert.match(md, /\| channel \| fast \| guarantee-preserving \| 1 \| 1 \/ 1 \/ 1 \| [^|]+\| 1\.000 \| 4\.000 \| 0\.000 \|/);
  assert.match(md, /\| channel \| fast \| theoretical upper bound \| 1 \| 1 \/ 1 \/ 1 \| [^|]+\| 1\.000 \| 4\.000 \| 4\.000 \|/);
});
