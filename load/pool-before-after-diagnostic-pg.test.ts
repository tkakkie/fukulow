import assert from 'node:assert/strict';
import test from 'node:test';
import { detailedStatementDeltas, parsePgSample, pgDeltas, pgSampleQuery, pgStatementsQuery, statementsQuery, statementDeltas } from './pool-before-after-diagnostic-pg.ts';

function sample(n:number,stats_reset='2026-12-05') {
  return JSON.stringify({
    state:{active:2,idle:4},wait:{'IO:WALSync':1,'Client:ClientRead':4,'none:none':1},
    activity:[{lastStatement:'signInLookup',state:'idle in transaction',wait:'Client:ClientRead',transactionAgeMs:30,activeQueryAgeMs:null}],
    database:{xact_commit:n,blks_hit:2*n,blks_read:n,temp_bytes:0,temp_files:0,stats_reset},
    wal:{wal_records:3*n,wal_bytes:100*n,stats_reset},
    wal_io:{wal_sync:n,wal_sync_time:null,stats_reset},
    checkpointer:{num_done:0,buffers_written:n,stats_reset},bgwriter:{maxwritten_clean:n,stats_reset},
  });
}

test('samples app-role backend states, waits and PostgreSQL 18 counter views', () => {
  assert.match(pgSampleQuery(false),/usename='fukulow_app' AND backend_type='client backend' AND pid<>pg_backend_pid\(\)/);
  assert.doesNotMatch(pgSampleQuery(false),/pg_stat_(io|wal|database|checkpointer|bgwriter)/);
  assert.match(pgSampleQuery(true),/FROM pg_stat_io WHERE object='wal'/);
  const first = parsePgSample(sample(1),true);
  assert.deepEqual(first.state,{active:2,idle:4});
  assert.equal(first.wait['IO:WALSync'],1);
  assert.equal(first.counters.wal.counters.wal_sync,null);
  assert.equal(first.counters.wal_io.counters.wal_sync_time,null);
  assert.throws(() => parsePgSample('{}',true),/Missing PostgreSQL counter group/);
  const fast = parsePgSample(sample(1),false);
  assert.deepEqual(fast.counters,{});
  assert.deepEqual(fast.activity,first.activity);
  assert.throws(() => parsePgSample(sample(1).replace('"signInLookup"','"raw SQL"'),false),/Invalid PostgreSQL activity sample/);
});

test('classifies arm A Channel-list counts from the first 1024 bytes of activity', () => {
  // Leading SQL from arm A (cac02bd), before the aliases used to identify arm B.
  const query = `
WITH unread_topics AS MATERIALIZED (
    SELECT t.channel_id, t.id, s.seq AS as_of_seq,
        COALESCE(tr.read_seq, p.initial_seq) AS read_seq,
        COALESCE(tr.read_ordinal, 0) AS read_ordinal,
        COALESCE(tr.read_own_ordinal, 0) AS read_own_ordinal
    FROM topics t
    JOIN channel_read_positions p ON p.organization_id = $1 AND p.member_id = $2
        AND p.membership_revision = $3 AND p.channel_id = t.channel_id
    LEFT JOIN topic_read_positions tr ON tr.organization_id = $1 AND tr.channel_id = t.channel_id
        AND tr.member_id = $2 AND tr.topic_id = t.id
    JOIN channel_message_sequences s ON s.organization_id = $1 AND s.channel_id = t.channel_id
    WHERE t.organization_id = $1 AND t.channel_id = ANY($4)
        AND t.last_seq > COALESCE(tr.read_seq, p.initial_seq)
        AND s.seq > COALESCE(tr.read_seq, p.initial_seq)
),
topic_unread AS (
    SELECT t.channel_id, t.id, t.as_of_seq, t.read_seq, t.read_ordinal, t.read_own_ordinal,
        (COALESCE(sum(k.appended) FILTER (WHERE k.member_id = '00000000-0000-0000-0000-000000000000'), 0)`;
  const activity = Buffer.from(query).subarray(0,1024).toString();
  assert.equal(Buffer.byteLength(activity),1024);
  assert.doesNotMatch(activity,/main_unread_count|missing_position/);
  const armA = pgSampleQuery(false).match(/WHEN query ~\* '([^']+)' THEN 'channelListCounts'/);
  assert.ok(armA,'arm A must have a prefix-only classification rule');
  const prefix = new RegExp(armA[1],'i');
  assert.match(activity,prefix);
  assert.doesNotMatch('SELECT c.channel_id, COALESCE(s.seq, 0)',prefix);
});

test('per-sample PostgreSQL changes handle unavailable fields, resets and missing baselines', () => {
  const first = parsePgSample(sample(5),true);
  const second = parsePgSample(sample(7),true);
  const deltas = pgDeltas(second,first);
  assert.deepEqual(deltas.database,{xact_commit:2,blks_read:2,blks_hit:4,temp_files:0,temp_bytes:0});
  assert.deepEqual(deltas.wal,{wal_records:6,wal_bytes:200,wal_fpi:null,wal_buffers_full:null,wal_sync:null,wal_sync_time:null});
  assert.deepEqual(deltas.wal_io,{wal_sync:2,wal_sync_time:null});
  assert.equal(deltas.checkpointer.buffers_written,2);
  assert.equal(deltas.bgwriter.maxwritten_clean,2);
  assert.equal(pgDeltas(first).database.xact_commit,null);
  assert.equal(pgDeltas(first,second).database.xact_commit,null);
  assert.equal(pgDeltas(parsePgSample(sample(10,'2026-12-06'),true),first).database.xact_commit,null);
});

test('differences only known top-level statement classes with a stable reset and no evictions', () => {
  assert.match(pgStatementsQuery,/AND toplevel/);
  assert.match(pgStatementsQuery,/pg_stat_statements_info/);
  assert.match(pgStatementsQuery,/\^\\s\*INSERT INTO messages \\\(/);
  const before = {reset:'2026-12-05',dealloc:0,statements:{channelListCounts:{calls:5,executionMs:10}}};
  const after = {reset:before.reset,dealloc:0,statements:{channelListCounts:{calls:8,executionMs:19},signInLookup:{calls:2,executionMs:12}}};
  assert.deepEqual(statementDeltas(before,after),{channelListCounts:{calls:3,executionMs:9,meanExecutionMs:3},
    signInLookup:{calls:2,executionMs:12,meanExecutionMs:6}});
  assert.throws(() => statementDeltas(before,{...after,dealloc:1}),/reset or evicted/);
  assert.throws(() => statementDeltas(before,{...after,reset:'changed'}),/reset or evicted/);
  assert.throws(() => statementDeltas(after,before),/Invalid statement statistics delta/);
});

test('A mixed snapshots add bounded query prefixes and statement counters to the existing selection', () => {
  assert.doesNotMatch(pgStatementsQuery,/queryid|shared_blks_hit|'entries'/);
  const query = statementsQuery(true);
  assert.match(query,/userid=.*'fukulow_app'\) AND toplevel/);
  assert.match(query,/queryid::text AS "queryId"/);
  assert.match(query,/WHEN query ~\* '\^\\s\*WITH unread_topics AS MATERIALIZED/);
  assert.match(query,/THEN\s+left\(btrim\(regexp_replace\(regexp_replace\(query, \$redact\$.*\), 512\)/);
  assert.match(query,/'rows',rows,'sharedBlocksHit',shared_blks_hit,\s*'sharedBlocksRead',shared_blks_read/);
});

test('detailed statement selection subtracts the baseline before ranking and retains count statements outside the top ten', () => {
  const entry = (queryId: string, executionMs: number, stage: string|null = null, calls = 1) => ({
    queryId,stage,query:'SELECT $1',executionMs,calls,rows:2*calls,sharedBlocksHit:3*calls,sharedBlocksRead:calls,
  });
  const common = {reset:'2026-12-05',dealloc:0,statements:{}};
  const before = {...common,entries:[entry('100',1000),entry('101',2000,'channelListCounts')]};
  const after = {...common,entries:[before.entries[0],entry('101',2001,'channelListCounts',2),entry('102',2,'channelListCounts'),
    ...Array.from({length:12},(_,i) => entry(String(i),100+i))]};
  const output = detailedStatementDeltas(before,after);
  assert.deepEqual(output.topByExecutionMs.map(row => row.queryId),['11','10','9','8','7','6','5','4','3','2']);
  assert.deepEqual(output.channelListCounts,[entry('102',2,'channelListCounts'),entry('101',1,'channelListCounts')]);
  assert.throws(() => detailedStatementDeltas(before,{...after,dealloc:1}),/reset or evicted/);
  assert.throws(() => detailedStatementDeltas(before,{...after,entries:after.entries.slice(1)}),/Unstable statement identities/);
  assert.throws(() => detailedStatementDeltas(before,{...after,entries:[...before.entries.slice(0,1),entry('101',0)]}),/Invalid detailed statement statistics delta/);
});
