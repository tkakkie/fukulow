import assert from 'node:assert/strict';
import test from 'node:test';
import { config, type Surface } from './config.ts';
import { judgeStatementBracket, judgeStatementIntervals, observedStatementsPerPage, poolStatementBuffers,
  type ObserverSnapshot, type StatementKey } from './statement-bracket.ts';

type Entry = ObserverSnapshot['entries'][number];
const entry = (identity: StatementKey): Entry => ({
  ...identity, statsSince: 'before', calls: 1, sharedHit: 1, sharedRead: 1, sharedDirtied: 0, sharedWritten: 0,
  localHit: 0, localRead: 0, localDirtied: 0, localWritten: 0, tempRead: 0, tempWritten: 0,
});
function evidence(surface: Surface, pages: number, hitsPerPage = 2) {
  const { target, support } = config.replay.observer.statements[surface];
  const wanted = [...target, ...support];
  const purger = config.replay.observer.purgerStatements.A;
  const primary = [...wanted.map(statement => statement.sql), ...purger].map((sql, index) =>
    [sql, { dbid: 1, userid: 2, toplevel: true, queryid: `92233720368547758${index}` }] as const);
  const bindings = Object.fromEntries(primary);
  const entries = primary.map(([, identity]) => entry(identity));
  const before: ObserverSnapshot = {
    statementsReset: 'reset-1', dealloc: 0, databaseReset: 'reset-2', maintenanceResets: { wal: 'reset-3' }, entries,
  };
  const after: ObserverSnapshot = {
    ...before,
    entries: entries.map((value, index) => ({
      ...value, calls: value.calls + (wanted[index]?.callsPerPage ?? 1) * pages,
      sharedHit: value.sharedHit + (index < target.length ? hitsPerPage : 100) * pages,
      sharedRead: value.sharedRead + pages,
    })),
  };
  return { before, after, bindings };
}

test('uses page SQL only and logs the live purger separately on each surface', () => {
  for (const surface of ['rest-50', 'rest-200', 'websocket', 'shared-refill'] as const) {
    const { before, after, bindings } = evidence(surface, 10);
    const result = judgeStatementBracket(surface, 'A', 10, bindings, before, after);
    assert.equal(result.status, 'PASS');
    if (result.status !== 'PASS') continue;
    assert.equal(result.buffersPerPage, surface === 'shared-refill' ? 6 : 3);
    const statementsPerPage = { 'rest-50': 5, 'rest-200': 5, websocket: 11, 'shared-refill': 2 }[surface];
    assert.equal(result.statementCalls, 10 * statementsPerPage);
    assert.equal(result.statementsPerPage, statementsPerPage);
    const [purge] = config.replay.observer.purgerStatements.A;
    assert.equal(result.background[purge]?.sharedHit, 1000);
  }
});

test('per-page statement evidence requires four valid blocks with consistent counts', () => {
  const rest = evidence('rest-50', 10);
  const restBlock = judgeStatementBracket('rest-50', 'A', 10, rest.bindings, rest.before, rest.after);
  const ws = evidence('websocket', 10);
  const wsBlock = judgeStatementBracket('websocket', 'A', 10, ws.bindings, ws.before, ws.after);
  assert.equal(observedStatementsPerPage([restBlock, restBlock, restBlock, restBlock]), 5);
  assert.equal(observedStatementsPerPage([restBlock, restBlock, restBlock]), null);
  assert.equal(observedStatementsPerPage([restBlock, restBlock, restBlock, wsBlock]), null);
  assert.equal(observedStatementsPerPage([restBlock, restBlock, restBlock, { status: 'INVALID', reason: 'reset' }]), null);
});

test('pooled buffers divide total target buffers by total pages', () => {
  const blocks = [1, 2, 3, 4].map(pages => {
    const { before, after, bindings } = evidence('rest-50', pages, pages);
    return judgeStatementBracket('rest-50', 'A', pages, bindings, before, after);
  });
  assert.equal(poolStatementBuffers(blocks), 4);
  assert.equal(poolStatementBuffers(blocks.slice(1)), null);
});

test('split SQL deltas equal the full block rule and exclude gap activity', () => {
  const { before, after, bindings } = evidence('websocket', 1600, 4);
  const firstEnd = evidence('websocket', 800, 1).after;
  // Call count drift in either half still uses the preregistered gate on the block total.
  const first = { before, after: { ...firstEnd, entries: firstEnd.entries.map(row => ({ ...row, calls: row.calls - 1 })) } };
  const idleOnly = { ...before.entries[0], queryid: '123', calls: 1, sharedHit: 123 };
  const idle = (rows: readonly Entry[]) => [...rows.map(row => ({ ...row, calls: row.calls + 100, sharedHit: row.sharedHit + 1000 })), idleOnly];
  const second = { before: { ...before, entries: idle(first.after.entries) }, after: { ...after, entries: idle(after.entries) } };
  assert.deepEqual(judgeStatementIntervals('websocket', 'A', 1600, bindings, [first, second]),
    judgeStatementBracket('websocket', 'A', 1600, bindings, before, after));
  for (const intervals of [
    [first, { before: { ...second.before, dealloc: 1 }, after: { ...second.after, dealloc: 1 } }],
    [first, { ...second, after: { ...second.after, entries: [...second.after.entries.slice(0, -1), { ...idleOnly, sharedHit: 124 }] } }],
  ]) assert.equal(judgeStatementIntervals('websocket', 'A', 1600, bindings, intervals).status, 'INVALID');
});

test('rejects target and support call-count differences', () => {
  const { before, after, bindings } = evidence('websocket', 10);
  for (const index of [0, 1, 2, 3, 4]) {
    const drifted = after.entries.map((value, i) => i === index ? { ...value, calls: value.calls + 1 } : value);
    const result = judgeStatementBracket('websocket', 'A', 10, bindings, before, { ...after, entries: drifted });
    assert.equal(result.status, 'INVALID');
    assert.match(result.reason, /call count/);
  }
});

test('matches full statement keys and rejects any other shared-buffer activity', () => {
  const { before, after, bindings } = evidence('rest-50', 10);
  const target = after.entries[0];
  for (const identity of [{ dbid: 3 }, { userid: 4 }, { toplevel: false }, { queryid: '1' }]) {
    const other = { ...target, ...identity, sharedHit: 0, sharedRead: 0, sharedDirtied: 1 };
    assert.equal(judgeStatementBracket('rest-50', 'A', 10, bindings, before, { ...after, entries: [...after.entries, other] }).status, 'INVALID');
  }
  const utility = { ...entry({ ...target, queryid: '1' }), sharedHit: 0, sharedRead: 0 };
  assert.equal(judgeStatementBracket('rest-50', 'A', 10, bindings, before, { ...after, entries: [...after.entries, utility] }).status, 'PASS');
});

test('rejects reset markers, moved stats_since, disappearing entries and decreasing buffer counters', () => {
  const { before, after, bindings } = evidence('rest-200', 10);
  const [first, ...rest] = after.entries;
  for (const changed of [
    { ...after, statementsReset: 'changed' },
    { ...after, databaseReset: 'changed' },
    { ...after, dealloc: 1 },
    { ...after, maintenanceResets: { wal: 'changed' } },
    { ...after, entries: [{ ...first, statsSince: 'changed' }, ...rest] },
    { ...after, entries: [{ ...first, sharedRead: 0 }, ...rest] },
    { ...after, entries: rest },
  ]) assert.equal(judgeStatementBracket('rest-200', 'A', 10, bindings, before, changed).status, 'INVALID');
  assert.equal(judgeStatementBracket('rest-200', 'A', 10, {}, before, after).status, 'INVALID');
});
