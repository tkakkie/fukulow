import test from 'node:test';
import assert from 'node:assert/strict';
import { assertGeneratorVuCap, deriveVuCap, generatorConfig, generatorMetadata, generatorSocketOptions } from './pool-before-after-config.ts';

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

test('the memory cap subtracts fixed RSS and floors the remaining budget', () => {
  assert.equal(deriveVuCap(4096,128,1.5),2645);
});

test('every lane preallocates its full VU limit within timeout demand', () => {
  for (const smoke of [false,true]) for (const mixed of [false,true]) {
    const {lanes,scenarios} = generatorConfig(smoke,mixed);
    for (const lane of lanes) {
      const config = scenarios[lane.name];
      assert.ok(config.maxVUs <= lane.rate*11);
      assert.equal(config.preAllocatedVUs,config.maxVUs);
      // The executor patch uses whole-nanosecond ticks. All fixed rates divide one second.
      assert.equal(1_000_000_000%lane.rate,0);
    }
  }
  const smokeSend = generatorConfig(true,false).scenarios;
  assert.equal(smokeSend.step_1_send.maxVUs,550);
});

test('the mixed step splits its cap proportionally after reserving the continuous reader', () => {
  const {vuCap,send,mixed} = generatorMetadata(false);
  assert.deepEqual(mixed.reader,send.reader);
  assert.equal(mixed.reader.preAllocatedVUs,22);
  assert.equal(mixed.reader.maxVUs,22);
  const available = vuCap - 22;
  const shares = [mixed.step_4_send.maxVUs,mixed.step_4_reads.maxVUs,mixed.step_4_signin.maxVUs];
  assert.equal(shares.reduce((sum,share) => sum + share,0),available);
  const ideal = [2000,500,20].map(rate => rate * available / 2520);
  assert.ok(shares.every((share,index) => Math.abs(share - ideal[index]) < 1));
  assert.deepEqual(shares,[3456,864,34]);
  assert.equal(send.step_1_send.maxVUs,2750);
  assert.equal(send.step_4_send.maxVUs,available);
});

test('smoke and formal plans pass the concurrent maxVUs guard and fit the socket limits', () => {
  for (const smoke of [true,false]) {
    const {vuCap,send,mixed} = generatorMetadata(smoke);
    assert.doesNotThrow(() => assertGeneratorVuCap(send,'send'));
    assert.doesNotThrow(() => assertGeneratorVuCap(mixed,'mixed'));
    assert.ok(vuCap<65536);
    assert.ok(vuCap<65535-1024+1);
  }
  assert.deepEqual(generatorSocketOptions,['--ulimit','nofile=65536:65536',
    '--sysctl','net.ipv4.ip_local_port_range=1024 65535']);
});

test('the Go memory target leaves the headroom below the container limit, and evidence records it', () => {
  assert.deepEqual(generatorMetadata(false).memoryOptions,['--memory','4096m','--memory-swap','4096m','-e','GOMEMLIMIT=3584MiB']);
});

test('the startup guard rejects maxVUs oversubscription during a graceful-stop overlap', () => {
  const {scenarios} = generatorConfig(false,false);
  // Moving step 4 one second earlier creates a real overlap with step 3's drain.
  scenarios.step_4_send.startTime='212s';
  assert.throws(() => assertGeneratorVuCap(scenarios,'send'),
    /Generator send plan exceeds VU cap at 212s: concurrent maxVUs \d+ > \d+/);
});

test('generator metadata serializes the memory model, budget and actual per-scenario shares', () => {
  const metadata = JSON.parse(JSON.stringify(generatorMetadata(false)));
  assert.equal(metadata.budgetMiB,4096);
  assert.equal(metadata.measuredFixedMiB,77.846);
  assert.equal(metadata.measuredMiBPerVu,0.801198);
  assert.equal(metadata.headroomMiB,512);
  assert.equal(metadata.vuCap,4376);
  assert.equal(metadata.vuCap,deriveVuCap(metadata.budgetMiB - metadata.headroomMiB,
    metadata.measuredFixedMiB,metadata.measuredMiBPerVu));
  assert.deepEqual(metadata.send,generatorConfig(false,false).scenarios);
  assert.deepEqual(metadata.mixed,generatorConfig(false,true).scenarios);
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
