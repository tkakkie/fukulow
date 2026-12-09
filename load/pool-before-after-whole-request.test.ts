import assert from 'node:assert/strict';
import test from 'node:test';
import { generatorConfig } from './pool-before-after-config.ts';
import { fixedMetrics, fixedThresholds, outcome, wholeRequestMs } from './pool-before-after-whole-request.ts';
import { plan } from './pool-before-after-summary.ts';

test('whole-request samples include all four timing components',()=>{
  assert.equal(wholeRequestMs({blocked:17,connecting:3,tls_handshaking:9,duration:42}),71);
});

test('existing response classification distinguishes HTTP timeout, dial timeout and HTTP errors',()=>{
  const cases=[
    [200,undefined,'accepted'],[201,0,'accepted'],[299,0,'accepted'],[300,0,'otherErrors'],
    [409,0,'otherErrors'],[429,0,'rejected429'],[503,0,'rejected503'],[500,0,'otherErrors'],
    [0,1050,'clientTimeouts'],[200,1050,'clientTimeouts'],[0,1211,'transportErrors'],
    [0,1212,'transportErrors'],[0,undefined,'transportErrors'],
  ] as const;
  for (const [status,code,expected] of cases) assert.equal(outcome(status,code),expected);
});

test('reads successful whole-request sample count and percentiles separately from legacy duration',()=>{
  const {lanes,duration}=generatorConfig(false,true);
  const data=fixedMetrics({
    'pool_whole_request_ms{scenario:step_1_send}':{values:{count:14900,med:9.5,'p(95)':100.125,'p(99)':200}},
    'pool_success_ms{scenario:step_1_send}':{values:{count:14900,med:3,'p(95)':7,'p(99)':9}},
    'pool_attempted{scenario:step_1_send}':{values:{count:14995}},
    'dropped_iterations{scenario:step_1_send}':{values:{count:5}},
    'dropped_iterations{scenario:step_1_signin}':{values:{count:1}},
  },plan(),lanes,duration,'run');
  assert.deepEqual(data.steps[0].operations.send,{planned:15000,started:14995,dropped:5,
    wholeRequestMs:{count:14900,p50:9.5,p95:100.125,p99:200}});
  assert.equal(data.steps[0].operations.reads?.planned,30000);
  assert.equal(data.steps[0].operations.reads?.dropped,0);
  assert.equal(data.steps[0].operations.signin?.planned,1200);
  assert.equal(data.steps[0].operations.signin?.dropped,1);
  assert.equal(data.steps[1].operations.send?.dropped,0);
});

test('continuous reader drop counters are attributed by scheduled second and reconciled with drain drops',()=>{
  const {lanes,duration}=generatorConfig(false,false);
  const data=fixedMetrics({
    'dropped_iterations{scenario:reader}':{values:{count:5}},
    'dropped_iterations{scenario:reader,pool_reader_second:59}':{values:{count:1}},
    'dropped_iterations{scenario:reader,pool_reader_second:60}':{values:{count:2}},
    'dropped_iterations{scenario:reader,pool_reader_second:71}':{values:{count:1}},
    'dropped_iterations{scenario:reader,pool_reader_second:283}':{values:{count:1}},
    'pool_reader_started{scenario:step_1_reader}':{values:{count:119}},
    'pool_attempted{scenario:step_1_reader}':{values:{count:118}},
  },plan(),lanes,duration,'reader');
  assert.deepEqual(data.steps.map(s=>s.operations.reader?.dropped),[1,1,0,0]);
  assert.equal(data.steps[0].operations.reader?.started,119);
  assert.equal(data.steps[0].operations.reader?.planned,120);
  assert.equal(data.readerDrainDrops,3);
  assert.deepEqual(Object.keys(data.steps[0].operations),['send','reader']);
  const thresholds=fixedThresholds(plan(),lanes,duration);
  for (const second of [0,59,60,71,283]) {
    assert.deepEqual(thresholds[`dropped_iterations{scenario:reader,pool_reader_second:${second}}`],['count>=0']);
  }
});

test('missing or empty metric series never fabricate successful timings',()=>{
  const {lanes,duration}=generatorConfig(false,false);
  const r=fixedMetrics({'pool_whole_request_ms{scenario:step_1_send}':{values:{count:0,med:0,'p(95)':0,'p(99)':0}}},
    plan(),lanes,duration,'empty');
  for (const name of ['send','reader'] as const) {
    assert.deepEqual(r.steps[0].operations[name]?.wholeRequestMs,{count:0,p50:null,p95:null,p99:null});
    assert.equal(r.steps[0].operations[name]?.started,null);
  }
});
