import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { checked, execute } from './dms-formal-exec.ts';
import { temporary } from './dms-formal-run-fixture.ts';
import { receiptBucket, shortSchedule } from './dms-formal-timing.ts';

test('preliminary summary preserves aggregate with old and tagged round fixtures',async t=>{
  for(const tagged of [false,true]) {
    const path=temporary(t);mkdirSync(path+'/shard-0');
    writeFileSync(path+'/shard-0/metrics.json',JSON.stringify({type:'Point',metric:'dm_round_ms',data:{time:new Date().toISOString(),value:42,tags:tagged?{attempts:'5'}:{}}})+'\n');
    await checked(execute,{program:'env',args:['DM_SHARDS=1',process.execPath,resolve(import.meta.dirname,'dms-summary.ts'),path],timeout:10000});
    const summary=JSON.parse(readFileSync(path+'/combined.json','utf8'));
    assert.equal(summary.latencies.dm_round_ms.p99,42);
    if(tagged)assert.equal(summary.latencies['dm_round_ms:attempts=5'].p99,42);
  }
});

test('a short core includes peer receipts by Send time across both boundaries',async t=>{
  const path=temporary(t);
  mkdirSync(path+'/shard-0');
  const {from,to}=shortSchedule(1_800_000_001_234,30);
  const sendTimes=[from-1,from,to-1,to];
  assert.deepEqual(sendTimes.map(sent=>receiptBucket(sent,from,to)),[from-60_000,from,from,to]);
  const latencies=[100,20,50,200];
  const metrics=sendTimes.flatMap((sent,index)=>['dm_expected_peer','dm_received_peer','dm_receipt_ms'].map(metric=>({
    type:'Point',metric,data:{time:new Date(sent+latencies[index]!).toISOString(),value:metric==='dm_receipt_ms'?latencies[index]:1,
      tags:{sentBucket:String(receiptBucket(sent,from,to))}},
  })));
  writeFileSync(path+'/shard-0/metrics.json',metrics.map(point=>JSON.stringify(point)).join('\n')+'\n');
  await checked(execute,{program:'env',args:['DM_SHARDS=1',`DM_WINDOW_FROM=${from}`,`DM_WINDOW_TO=${to}`,process.execPath,resolve(import.meta.dirname,'dms-summary.ts'),path],timeout:10000});
  const summary=JSON.parse(readFileSync(path+'/combined.json','utf8'));
  assert.equal(summary.counters.dm_expected_peer,2);
  assert.equal(summary.counters.dm_received_peer,2);
  assert.equal(summary.peerMissing,0);
  assert.deepEqual(summary.latencies.dm_receipt_ms,{samples:2,p50:20,p95:50,p99:50,max:50});
});
