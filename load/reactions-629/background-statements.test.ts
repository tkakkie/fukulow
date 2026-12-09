import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { config } from './config.ts';
import { bindBackground, sessionRecheckCalls } from './statement-bindings.ts';
import { judgeStatementBracket, type ObserverSnapshot } from './statement-bracket.ts';
import type { StatementObservation } from './statement-observer.ts';

const dbid = 16384;
const roles = { api: 16385, owner: 10, refill: 17222, purger: 17223 };
const entries: StatementObservation['entries'] =
  JSON.parse(readFileSync(new URL('./fixtures/background-observation.json', import.meta.url), 'utf8'));
const observed = { dbid, roles, entries, instance: 'test', observer: 17221 };
const session = entries.find(entry => entry.queryid === '1127025833642013300')!;
const discovery = entries.find(entry => entry.queryid === '-6673563747914484969')!;

test('binds the observed SECURITY DEFINER and DM reclamation SQL by role, level and text', () => {
  assert.deepEqual(Object.values(bindBackground('A', observed, entries)).map(key => key.queryid).sort(),
    ['-1522522243935146215', '-6673563747914484969', '-988885222448581045', '2949996617171120413']);
  assert.deepEqual(Object.values(bindBackground('B', observed, entries)).map(key => key.queryid).sort(),
    ['-1522522243935146215', '-988885222448581045', '2949996617171120413']);
  for (const changed of [{ userid: roles.purger }, { dbid: 1 }, { toplevel: true },
    { query: discovery.query!.replace('after_id', 'another_id') }, { query: null }]) {
    assert.deepEqual(bindBackground('A', observed, [{ ...discovery, ...changed }]), {});
  }
  assert.throws(() => bindBackground('A', observed, [discovery, { ...discovery, queryid: '1' }]), /Ambiguous/);
});

test('the Session clock recognizes only the observed API query and stays outside bracket attribution', () => {
  assert.equal(sessionRecheckCalls(observed), session.calls);
  assert.equal(sessionRecheckCalls({ ...observed, entries: [{ ...session, userid: roles.purger }] }), 0);
  assert.deepEqual(bindBackground('B', observed, [session]), {});
});

test('attributes maintenance deltas without hiding an extra WebSocket access or Session call', () => {
  const pageSql = [...config.replay.observer.statements.websocket.target, ...config.replay.observer.statements.websocket.support];
  const purgerSql = config.replay.observer.purgerStatements.A;
  const counters = { statsSince: 'start', calls: 0, sharedHit: 0, sharedRead: 0, sharedDirtied: 0,
    sharedWritten: 0, localHit: 0, localRead: 0, localDirtied: 0, localWritten: 0, tempRead: 0, tempWritten: 0 };
  const bindings = Object.fromEntries([...pageSql.map(x => x.sql), ...purgerSql].map((name, i) =>
    [name, { dbid, userid: i < pageSql.length ? roles.api : roles.purger, toplevel: true, queryid: String(i + 1) }]));
  const before: ObserverSnapshot = { dealloc: 0, statementsReset: 'start', databaseReset: 'start', maintenanceResets: {},
    entries: Object.values(bindings).map(key => ({ ...key, ...counters })) };
  const pageEntries = before.entries.map((entry, i) => ({ ...entry, calls: pageSql[i]?.callsPerPage ?? 1, sharedHit: 4 }));
  const background = entries.filter(entry => entry !== session).map(entry => ({ ...counters, ...entry, sharedHit: 99 }));
  const judge = (additional: ObserverSnapshot['entries']) => {
    const after = { ...before, entries: additional };
    return judgeStatementBracket('websocket', 'A', 1, bindings, before, after, bindBackground('A', observed, additional));
  };
  const result = judge([...pageEntries, ...background]);
  assert.equal(result.status, 'PASS');
  if (result.status === 'PASS') {
    assert.equal(result.statementsPerPage, 11);
    assert.equal(result.buffersPerPage, 4);
    assert.equal(result.background['fukulow_receipt_discovery_organizations body']?.sharedHit, 99);
  }
  const withSession = judge([...pageEntries, ...background, { ...counters, ...session, sharedHit: 5 }]);
  assert.equal(withSession.status, 'INVALID');
  if (withSession.status === 'INVALID') assert.match(withSession.reason, /unexpected shared-buffer activity/);
  const extraAccess = judge([...pageEntries.map((entry, index) => index === 2 ? { ...entry, calls: 5 } : entry), ...background]);
  assert.equal(extraAccess.status, 'INVALID');
  if (extraAccess.status === 'INVALID') assert.match(extraAccess.reason, /unexpected call count/);
});
