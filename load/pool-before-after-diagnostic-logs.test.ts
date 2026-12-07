import assert from 'node:assert/strict';
import test from 'node:test';
import { parseAppLog, parseProbeLogs, parseRequestTimings, summarizeAppLogs } from './pool-before-after-diagnostic-logs.ts';

const timestamp = '2026-12-05T00:00:00.000000000Z';
const at = Date.parse(timestamp);
const structured = (fields:object,span?:object) => timestamp+' '+JSON.stringify({target:'fukulow',fields,span});

test('filters application logs to recognized events and refusal statuses', () => {
  assert.deepEqual(parseAppLog(structured({event:'database_failure',kind:'pool_timeout'}),'A'),
    {at,event:'database_failure',fields:{kind:'pool_timeout'}});
  assert.equal(parseAppLog(structured({event:'admission_rejected',kind:'password',count:12}),'A')?.fields.count,12);
  assert.equal(parseAppLog(structured({event:'channel_list_admission',running_peak:4}),'A')?.fields.running_peak,4);
  assert.equal(parseAppLog(structured({event:'work_deadline_expired',operation:'send'}),'A')?.fields.operation,'send');
  assert.equal(parseAppLog(structured({event:'http_completed'},{status:503}),'A')?.fields.status,503);
  assert.equal(parseAppLog(structured({event:'http_completed'},{status:200}),'A'),undefined);
  assert.equal(parseAppLog(structured({event:'server_listening'}),'A'),undefined);
});

test('drops events containing Session tokens, passwords, emails or malformed legacy fields', () => {
  const event = {event:'database_failure',kind:'pool_timeout'};
  for (const field of [{message:'Bearer secret'},{details:'f'.repeat(64)},{email:'alice@example.invalid'},
    {nested:{password:'secret'}},{session_token:'opaque'},{message:'alice@example.invalid'}]) {
    assert.equal(parseAppLog(structured({...event,...field}),'A'),undefined);
  }
  assert.equal(parseAppLog(structured(event,{authorization:'Bearer secret'}),'A'),undefined);
  const legacy = 'database operation failed: pool timed out while waiting for an open connection';
  assert.equal(parseAppLog(timestamp+' '+legacy+' password=secret','B'),undefined);
  assert.equal(parseAppLog(timestamp+' '+legacy,'B')?.fields.kind,'pool_timeout');
  assert.equal(parseAppLog(timestamp+' '+legacy,'A'),undefined);
  const scopeId = '55b00b01-3432-41b6-a124-5966ad108230';
  assert.equal(parseAppLog(timestamp+` admission_rejected operation=send scope=global_queue organization=${scopeId} channel=${scopeId}`,'B')?.fields.scope,'global_queue');
  assert.equal(parseAppLog(timestamp+` work_deadline_expired operation=send organization=${scopeId} channel=secret`,'B'),undefined);
});

test('pool counters are differenced independently per pool with a missing first baseline', () => {
  const pool = (name:string,second:number,count:number,timeout:number) => parseAppLog(structured({
    event:'pool_stats',version:3,pool:name,sample_started_unix_ms:at+1000*second,
    sample_sequence:second,in_use:2,waiting:3,checkout_in_use_peak:4,acquire_in_flight_peak:5,peak_counts_valid:true,
    wait_le_100_us:count-2,wait_count:count,acquire_timeout:timeout,
  }),'A')!;
  const {poolSamples,timeoutTimes} = summarizeAppLogs([
    pool('general',1,10,1),pool('send_admitted',1,40,2),pool('general',2,15,3),pool('send_admitted',2,41,2),
    parseAppLog(structured({event:'database_failure',kind:'pool_timeout'}),'A')!,
  ]);
  assert.deepEqual(timeoutTimes,[at]);
  assert.deepEqual(poolSamples.map(s => [s.pool,s.acquire_timeouts,s.waitHistogramCumulativeBucketDeltas.wait_count]),
    [['general',null,null],['send_admitted',null,null],['general',2,5],['send_admitted',0,1]]);
  assert.equal(poolSamples[2].at,at+2000);
  assert.equal((poolSamples[2] as Record<string,unknown>).checkout_in_use_peak,4);
});

test('parses raw generator probes without mixing them into lane outcomes', () => {
  const sample = {second:2,at:at+2010,scheduledAt:at+2000,dispatchLagMs:10,activeVUs:123};
  assert.deepEqual(parseProbeLogs(`POOL_RESULT {}\nPOOL_PROBE ${JSON.stringify(sample)}\nPOOL_PROBE broken\n`),
    {samples:[sample],malformed:1});
});

test('retains correlation and numeric timing fields from known diagnostic lanes only', () => {
  const timing = {kind:'reads',index:500,at,status:200,errorCode:0,duration:50,blocked:1,connecting:0,
    sending:0.1,waiting:49.5,receiving:0.4,wallMs:51};
  assert.deepEqual(parseRequestTimings([
    'POOL_TIMING broken',
    'POOL_TIMING '+JSON.stringify({...timing,kind:'unknown'}),
    'POOL_TIMING '+JSON.stringify({...timing,waiting:-1}),
    'POOL_TIMING '+JSON.stringify({...timing,body:'discarded'}),
  ].join('\n')),[timing]);
});
