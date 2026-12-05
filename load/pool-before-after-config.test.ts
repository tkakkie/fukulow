import test from 'node:test';
import assert from 'node:assert/strict';
import { generatorConfig, generatorSocketOptions } from './pool-before-after-config.ts';

test('no scenario preallocates fewer VUs than origin/main', () => {
  // Verified from origin/main:load/pool-before-after-load.ts for PR #570.
  const previous = {send:100,reads:50,signin:10,reader:10};
  for (const smoke of [false,true]) for (const mixed of [false,true]) {
    const {lanes,scenarios} = generatorConfig(smoke,mixed);
    for (const lane of lanes) {
      assert.ok(scenarios[lane.name].preAllocatedVUs >= previous[lane.exec as keyof typeof previous],
        `${lane.name} (smoke=${smoke}, mixed=${mixed}) must retain its previous VU floor`);
    }
  }
});

test('every arrival lane preallocates enough VUs for the full 10-second timeout plus margin', () => {
  for (const smoke of [false,true]) for (const mixed of [false,true]) {
    const {lanes,scenarios} = generatorConfig(smoke,mixed);
    for (const lane of lanes) {
      const config = scenarios[lane.name];
      assert.equal(config.preAllocatedVUs,lane.rate*11);
      assert.equal(config.maxVUs,config.preAllocatedVUs);
      // The executor patch uses whole-nanosecond ticks. All fixed rates divide one second.
      assert.equal(1_000_000_000%lane.rate,0);
    }
  }
  assert.deepEqual([1,2,3,4].map(i=>generatorConfig(false,true).scenarios[`step_${i}_send`].maxVUs),
    [2750,5500,11000,22000]);
});

test('the continuous reader reserves its own pool even while every mixed lane is saturated', () => {
  const send = generatorConfig().scenarios.reader;
  const mixed = generatorConfig(false,true).scenarios.reader;
  assert.deepEqual(mixed,send);
  assert.equal(mixed.preAllocatedVUs,22);
  // At 2/s, a 5.5-second response can occupy 11 VUs. A full 10-second timeout can occupy 20.
  assert.ok(mixed.preAllocatedVUs>20);
});

type Scenarios = ReturnType<typeof generatorConfig>['scenarios'];

// Compute the planned peak over duration + gracefulStop, processing equal-time
// events in scenario order (startTime, then name). This does not assert when
// k6 actually initializes or releases VUs at a step boundary.
function peakPlannedVUs(scenarios:Scenarios) {
  const ordered = Object.entries(scenarios).sort(([an,a],[bn,b])=>
    parseFloat(a.startTime)-parseFloat(b.startTime) || an.localeCompare(bn));
  const events = ordered.flatMap(([,s],order)=>[
    {time:parseFloat(s.startTime),delta:s.preAllocatedVUs,order},
    {time:parseFloat(s.startTime)+parseFloat(s.duration)+parseFloat(s.gracefulStop),delta:-s.preAllocatedVUs,order},
  ]).sort((a,b)=>a.time-b.time || a.order-b.order);
  let current=0,peak=0;
  for (const event of events) { current+=event.delta;peak=Math.max(peak,current); }
  assert.equal(current,0);
  return peak;
}

test('peak initialized VUs are bounded for smoke/formal send/mixed execution plans', () => {
  for (const smoke of [true,false]) for (const mixed of [false,true]) {
    const {scenarios} = generatorConfig(smoke,mixed);
    const peak = peakPlannedVUs(scenarios);
    assert.equal(peak, (smoke?50:2000)*11+(mixed?520*11:0)+22);
    assert.ok(peak<65536);
    assert.ok(peak<65535-1024+1);
  }
  assert.deepEqual(generatorSocketOptions,['--ulimit','nofile=65536:65536',
    '--sysctl','net.ipv4.ip_local_port_range=1024 65535']);
});

test('peak calculation includes graceful-stop overlaps rather than only active arrivals', () => {
  const {scenarios} = generatorConfig(false,false);
  // Moving step 4 one second earlier creates a real overlap with step 3's drain.
  scenarios.step_4_send.startTime='212s';
  assert.equal(peakPlannedVUs(scenarios),11000+22000+22);
});

test('measured schedules, drains, rates and executors remain unchanged with no warm-up', () => {
  for (const smoke of [false,true]) for (const mixed of [false,true]) {
    const {lanes,duration,scenarios} = generatorConfig(smoke,mixed);
    const rates = smoke ? [50] : [250,500,1000,2000];
    const seconds = smoke ? 10 : 60;
    const expected = rates.flatMap((rate,index) => {
      const start = index*71;
      const name = `step_${index+1}`;
      return [
        {name:`${name}_send`,rate,seconds,start,exec:'send'},
        ...(mixed ? [
          {name:`${name}_reads`,rate:500,seconds,start,exec:'reads'},
          {name:`${name}_signin`,rate:20,seconds,start,exec:'signin'},
        ] : []),
      ];
    });
    assert.equal(duration,smoke ? 21 : 284);
    expected.push({name:'reader',rate:2,seconds:duration,start:0,exec:'reader'});
    assert.deepEqual(lanes,expected);
    assert.equal(Object.keys(scenarios).length,expected.length);
    for (const lane of expected) {
      const {preAllocatedVUs,maxVUs,...config} = scenarios[lane.name];
      assert.deepEqual(config,{executor:'constant-arrival-rate',rate:lane.rate,timeUnit:'1s',
        duration:`${lane.seconds}s`,startTime:`${lane.start}s`,exec:lane.exec,gracefulStop:'11s'});
    }
  }
});
