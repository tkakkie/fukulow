import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePgSample, pgDeltas, pgSampleQuery } from './pool-before-after-diagnostic-pg.ts';

function sample(n:number,stats_reset='2026-12-05') {
  return JSON.stringify({
    state:{active:2,idle:4},wait:{'IO:WALSync':1,'Client:ClientRead':4,'none:none':1},
    database:{xact_commit:n,blks_hit:2*n,blks_read:n,temp_bytes:0,temp_files:0,stats_reset},
    wal:{wal_records:3*n,wal_bytes:100*n,stats_reset},
    wal_io:{wal_sync:n,wal_sync_time:null,stats_reset},
    checkpointer:{num_done:0,buffers_written:n,stats_reset},bgwriter:{maxwritten_clean:n,stats_reset},
  });
}

test('samples app-role backend states, waits and PostgreSQL 18 counter views', () => {
  assert.match(pgSampleQuery,/usename='fukulow_app' AND backend_type='client backend'/);
  assert.match(pgSampleQuery,/FROM pg_stat_io WHERE object='wal'/);
  const first = parsePgSample(sample(1));
  assert.deepEqual(first.state,{active:2,idle:4});
  assert.equal(first.wait['IO:WALSync'],1);
  assert.equal(first.counters.wal.counters.wal_sync,null);
  assert.equal(first.counters.wal_io.counters.wal_sync_time,null);
  assert.throws(() => parsePgSample('{}'),/Missing PostgreSQL counter group/);
});

test('per-sample PostgreSQL changes handle unavailable fields, resets and missing baselines', () => {
  const first = parsePgSample(sample(5));
  const second = parsePgSample(sample(7));
  const deltas = pgDeltas(second,first);
  assert.deepEqual(deltas.database,{xact_commit:2,blks_read:2,blks_hit:4,temp_files:0,temp_bytes:0});
  assert.deepEqual(deltas.wal,{wal_records:6,wal_bytes:200,wal_fpi:null,wal_buffers_full:null,wal_sync:null,wal_sync_time:null});
  assert.deepEqual(deltas.wal_io,{wal_sync:2,wal_sync_time:null});
  assert.equal(deltas.checkpointer.buffers_written,2);
  assert.equal(deltas.bgwriter.maxwritten_clean,2);
  assert.equal(pgDeltas(first).database.xact_commit,null);
  assert.equal(pgDeltas(first,second).database.xact_commit,null);
  assert.equal(pgDeltas(parsePgSample(sample(10,'2026-12-06')),first).database.xact_commit,null);
});
