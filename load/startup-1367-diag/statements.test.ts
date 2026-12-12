import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classify, summarizeStatements, timelineSavings, type Statement } from './statements.ts';

const scoped = 'WITH fukulow_context AS MATERIALIZED (SELECT set_config($5, $1::uuid::text, $6) AS id) ';
const auth = 'SELECT s.account_id, u.id FROM account_sessions s LEFT JOIN users u ON u.account_id=s.account_id';
const visibility = scoped + 'SELECT data.* FROM fukulow_context CROSS JOIN LATERAL (SELECT * FROM (SELECT visible FROM (SELECT 1) visibility) scoped) data';
const rootCandidate = scoped + 'SELECT data.* FROM (SELECT c.id FROM (SELECT id FROM users) u LEFT JOIN channels c ON c.id=$4) data';
const begin = 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY';
const tenant = 'SELECT set_config($2, $1, $3)';

test('SQL buckets recognize source shapes, including mixed statements and normalized parameters', () => {
  const examples = {
    [auth]: 'Session/auth',
    'SELECT EXISTS (SELECT 1 FROM account_sessions WHERE token_hash=$1)': 'Session/auth',
    [visibility]: 'authorization/visibility',
    [rootCandidate]: 'authorization/visibility',
    [tenant]: 'tenant setup',
    [scoped + 'SELECT pg_advisory_xact_lock_shared($1)']: 'watermark',
    'SELECT seq FROM channel_message_sequences WHERE organization_id=$1': 'watermark',
    'SELECT seq, mutation_seq FROM channel_message_sequences WHERE organization_id=$1': 'snapshot page',
    'WITH access AS MATERIALIZED (SELECT visible FROM (SELECT $1) c) SELECT * FROM topics t': 'snapshot page',
    'SELECT read_seq FROM channel_read_positions WHERE organization_id=$1': 'snapshot read position',
    'SELECT id,name,deactivated_at IS NOT NULL AS deactivated FROM users WHERE organization_id=$1 AND id=ANY($2)': 'snapshot authors',
    'SELECT c.id, c.name, c.visibility, u.role FROM users u LEFT JOIN channels c ON c.organization_id=$1': 'snapshot Channel list',
    'WITH unread_topics AS MATERIALIZED (SELECT * FROM topics t JOIN channel_read_positions p ON p.channel_id=t.channel_id) SELECT * FROM unread_topics': 'snapshot Channel list',
    'SELECT c.channel_id, COALESCE(s.seq, $5) AS as_of_seq, GREATEST(main.unread_count, $6) AS main_unread_count': 'snapshot Channel list',
    'SELECT history_generation FROM organizations WHERE organization_id=$1': 'snapshot history generation',
    ['  ' + begin + '\n']: 'transaction control',
    'COMMIT;': 'transaction control',
    'ROLLBACK': 'transaction control',
    'DELETE FROM account_sessions WHERE expires_at < now()': 'background/connection',
    'SELECT * FROM unexplained_query': 'other',
  };
  for (const [query, category] of Object.entries(examples)) assert.equal(classify(query), category, query);
});

const row = (query: string, calls: number, total_exec_time: number, rows = calls): Statement => ({
  query, queryid: query, calls, total_exec_time, mean_exec_time: total_exec_time / calls, rows,
  shared_blk_read_time: 0, shared_blk_write_time: 0,
});

test('DB aggregation divides by requests and counts explicit transactions separately', () => {
  const result = summarizeStatements([row(auth, 5, 10), row(begin, 5, 1, 0), row('COMMIT', 5, 1, 0),
    row('SELECT 1', 2, 9)], 5);
  assert.equal(result.callsPerRequest, 3);
  assert.equal(result.execMsPerRequest, 2.4);
  assert.deepEqual(result.explicitTransactionsPerRequest, { begin: 1, commit: 1, rollback: 0 });
  assert.deepEqual(result.totals.find((total) => total.category === 'Session/auth'),
    { category: 'Session/auth', callsPerRequest: 1, execMsPerRequest: 2, rowsPerRequest: 1, sharedIoMsPerRequest: 0 });
});

test('counterfactual avoids duplicate charge, retains Root candidate and leaves missing estimates blank', () => {
  const tx = [row(begin, 10, 10), row('BEGIN ISOLATION LEVEL READ COMMITTED', 5, 99),
    row('ROLLBACK', 10, 10), row('COMMIT', 5, 99), row(tenant, 10, 10), row(auth, 5, 5),
    row('SELECT EXISTS (SELECT 1 FROM account_sessions WHERE token_hash=$1)', 5, 9)];
  assert.deepEqual(timelineSavings([...tx, row(visibility, 5, 5)], 5, 'channel'), {
    sessionMs: 1, preBarrierMs: 1, extraVisibilityMs: 1,
    authTransactionMs: 3, separatePageTransactionMs: 3, retainedMs: 7, upperBoundMs: 8,
  });
  assert.equal(timelineSavings([...tx, row(rootCandidate, 5, 5)], 5, 'root').upperBoundMs, 7);
  assert.equal(timelineSavings([...tx, row(rootCandidate, 5, 5)], 5, 'root').retainedMs, 7);
  assert.equal(timelineSavings(tx, 5, 'channel').upperBoundMs, null);
  assert.equal(timelineSavings(tx, 5, 'channel').retainedMs, null);
  assert.equal(timelineSavings([...tx, row(visibility, 6, 6)], 5, 'channel').upperBoundMs, null);
});

test('counterfactual prices the read-only envelope with ROLLBACK, not the watermark COMMIT', () => {
  const tx = [row(begin, 10, 10), row('COMMIT', 15, 15), row(tenant, 10, 10), row(auth, 5, 5)];
  assert.equal(timelineSavings([...tx, row(visibility, 5, 5)], 5, 'channel').upperBoundMs, null);
  assert.equal(timelineSavings([...tx, row(visibility, 5, 5)], 5, 'channel').retainedMs, null);
});
