import {test, type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import {waitEdges,occupancyEdges,parseProductionPoolLine,pilotPoolReasons,productionPoolEvidence,type PoolRetention} from './dms-formal-pool.ts';
import { execute } from './dms-formal-exec.ts';
import {judge} from './dms-formal-judgment.ts';
import { readExpectedPoolLayout, recordExpectedPoolLayout } from './dms-formal-pool-layout.ts';
const from=Date.parse('2026-11-15T00:00:00Z'),to=from+20000;
const retained:PoolRetention={complete:true,startedAt:from-1000,endedAt:to+1000};
function fixture(waits:readonly number[]=[...Array(95).fill(10000),...Array(4).fill(50000),100000],active:(i:number)=>number=(i:number)=>i===20?32:24) {
  const rows: {timestamp:string;fields:Record<string, string | number | boolean>}[]=[];
  const occupancy=occupancyEdges.map(()=>0);
  for(let i=0;i<=20;i++) {
    const inUse=active(i);occupancyEdges.forEach((edge,j)=>{if(inUse<=edge)occupancy[j]++;});
    rows.push({timestamp:new Date(from+i*1000).toISOString(),fields:{event:'pool_stats',version:1,coverage:'application_after_connect',uncovered_paths:'startup_connect,migration_commands',interval_ms:1000,sample_sequence:i+1,sample_elapsed_ms:1000,in_use:inUse,idle:32-inUse,waiting:0,
      ...Object.fromEntries(['success','timeout','closed','io','database','other','cancelled'].map(name=>['acquire_'+name,name==='success'?i*waits.length:0])),
      ...Object.fromEntries(waitEdges.map(edge=>['wait_le_'+edge+'_us',i*waits.filter(value=>value<=edge).length])),wait_count:i*waits.length,
      ...Object.fromEntries(occupancyEdges.map((edge,j)=>['occupancy_le_'+edge,occupancy[j]])),occupancy_count:i+1}});
  }
  return rows;
}
const evaluate=(rows=fixture(),retention:PoolRetention|undefined=retained)=>productionPoolEvidence(rows.map(row=>JSON.stringify(row)),from,to,'single',retention);
const evaluateSplit=(rows: ReturnType<typeof fixture>, start=from, end=to)=>
  productionPoolEvidence(rows.map(row=>JSON.stringify(row)),start,end,'split',retained);
const poolRows=(result:ReturnType<typeof evaluate>)=>judge(result.evidence,'formal').rows.filter(row=>['pool.p95','pool.p99','pool.activeP95','pool.peak','pool.timeouts'].includes(row.budget));
test('production exact-edge window PASS: 10000/50000 us, occupancy 24 and peak 32',()=>{
  const result=evaluate();assert.deepEqual(result.reasons,[]);
  assert.deepEqual(poolRows(result).map(row=>row.value),[10,50,24,32,0]);
  assert.ok(poolRows(result).every(row=>row.status==='PASS'));
  assert.equal(judge(result.evidence,'formal').acceptance,false);
  const line='2026-11-15T00:00:00.000000000Z '+JSON.stringify(fixture()[0]);
  assert.equal(parseProductionPoolLine(line)?.at,from);
});
for(const [name,change,reason] of [
  ['missing all lines',(r:ReturnType<typeof fixture>)=>r.splice(0),/Missing pool_stats/],
  ['missing baseline',(r:ReturnType<typeof fixture>)=>r.shift(),/Missing baseline/],
  ['missing end',(r:ReturnType<typeof fixture>)=>r.pop(),/Missing end/],
  ['missing line',(r:ReturnType<typeof fixture>)=>r.splice(10,1),/sequence gap/],
  ['sequence restart',(r:ReturnType<typeof fixture>)=>r[10].fields.sample_sequence=1,/restart/],
  ['sequence duplicate',(r:ReturnType<typeof fixture>)=>r[10].fields.sample_sequence=10,/Non-monotonic/],
  ['sequence gap',(r:ReturnType<typeof fixture>)=>r[10].fields.sample_sequence=12,/sequence gap/],
  ['counter restart',(r:ReturnType<typeof fixture>)=>r[10].fields.acquire_success=0,/counter decrease/],
  ['elapsed gap',(r:ReturnType<typeof fixture>)=>r[10].fields.sample_elapsed_ms=2001,/elapsed/],
  ['clock mismatch',(r:ReturnType<typeof fixture>)=>r[10].fields.sample_elapsed_ms=800,/elapsed/],
  ['wrong coverage',(r:ReturnType<typeof fixture>)=>r[10].fields.coverage='requests_only',/coverage/],
  ['wrong uncovered paths',(r:ReturnType<typeof fixture>)=>r[10].fields.uncovered_paths='',/uncovered_paths/],
  ['version',(r:ReturnType<typeof fixture>)=>r[10].fields.version=2,/version/],
  ['extra field',(r:ReturnType<typeof fixture>)=>r[10].fields.tenant='no',/field set/],
  ['missing field',(r:ReturnType<typeof fixture>)=>delete r[10].fields.idle,/field set/],
  ['wrong type',(r:ReturnType<typeof fixture>)=>r[10].fields.in_use='24',/types/],
  ['negative counter',(r:ReturnType<typeof fixture>)=>r[10].fields.wait_count=-1,/types/],
  ['invalid histogram',(r:ReturnType<typeof fixture>)=>r[20].fields.wait_le_10000_us=2001,/histogram/],
  ['missing occupancy',(r:ReturnType<typeof fixture>)=>r[20].fields.occupancy_count=22,/Occupancy count/],
] as const)test('pool NOT EVALUATED: '+name,()=>{
  const rows=fixture();change(rows);const result=evaluate(rows);
  assert.match(result.reasons.join('; '),reason);assert.ok(poolRows(result).every(row=>row.status==='NOT EVALUATED'));
});
test('zero acquisitions is NOT EVALUATED',()=>assert.match(evaluate(fixture([])).reasons.join(),/Zero acquisitions/));
test('elapsed <=2s still requires >=99% expected samples',()=>{
  const rows=fixture();rows.forEach((row,i)=>{row.timestamp=new Date(from+i*1100).toISOString();row.fields.sample_elapsed_ms=1100;});
  assert.match(evaluate(rows).reasons.join(),/99%/);
});
for(const retention of [undefined,{...retained,complete:false,reason:'rotation loss'},{...retained,startedAt:from+1},{...retained,endedAt:to-1}])test('retention/capture loss is NOT EVALUATED: '+JSON.stringify(retention),()=>{
  const result=productionPoolEvidence(fixture().map(row=>JSON.stringify(row)),from,to,'single',retention);
  assert.ok(result.reasons.length);assert.ok(poolRows(result).every(row=>row.status==='NOT EVALUATED'));
});
for(const [name,waits,active,budget] of [
  ['p95',[...Array(94).fill(10000),...Array(6).fill(50000)],undefined,'pool.p95'],
  ['p99',[...Array(98).fill(10000),...Array(2).fill(100000)],undefined,'pool.p99'],
  ['occupancy p95',undefined,()=>32,'pool.activeP95'],
  ['peak 33',undefined,(i:number)=>i===20?33:24,'pool.peak'],
] as const)test('pool budget FAIL: '+name,()=>{
  // idle is a nonnegative raw gauge even when a hypothetical cap is exceeded.
  const rows=fixture(waits,active);for(const row of rows)row.fields.idle=Math.max(0,Number(row.fields.idle));
  const result=evaluate(rows);assert.deepEqual(result.reasons,[]);assert.equal(poolRows(result).find(row=>row.budget===budget)?.status,'FAIL');
});
test('one timeout FAILs; all other error/cancellation deltas are reported',()=>{
  const rows=fixture();for(const name of ['timeout','closed','io','database','other','cancelled'])rows[20].fields['acquire_'+name]=1;
  const result=evaluate(rows);assert.equal(poolRows(result).find(row=>row.budget==='pool.timeouts')?.status,'FAIL');
  for(const name of ['closed','io','database','other','cancelled'])assert.equal(result.evidence['pool.acquire_'+name],1);
});
for(const event of ['measure_hold','measure_pool'])test('reject '+event,()=>assert.match(productionPoolEvidence([event,...fixture().map(row=>JSON.stringify(row))],from,to,'single',retained).reasons.join(),/Rejected/));

test('restart before baseline cannot be hidden by boundary selection',()=>{
  const rows=fixture();const earlier=structuredClone(rows[0]);
  earlier.timestamp=new Date(from-1000).toISOString();earlier.fields.sample_sequence=100;
  rows.unshift(earlier);assert.match(evaluate(rows).reasons.join(),/restart/);
});
test('wall-clock reversal is not sorted away',()=>{
  const rows=fixture();rows[10].timestamp=rows[9].timestamp;
  assert.match(evaluate(rows).reasons.join(),/Non-monotonic.*timestamps/);
});

test('production pool parser rejects instrumented and malformed lines',async()=>{
  const {parseProductionPoolLine,productionPoolEvidence}=await import('./dms-formal-pool.ts');
  for(const line of ['','{}','event=measure_pool us=1 active=0 size=32 error=false','event=measure_hold op=x wait_us=1 hold_us=1 active=0 waiting=0 http=0 acquired=true'])assert.equal(parseProductionPoolLine(line),undefined);
  assert.match(productionPoolEvidence(['{}'],0,1000,'single',{complete:true,startedAt:0,endedAt:1000}).reasons.join(),/Missing pool_stats/);
});

function v2Rows(rows: ReturnType<typeof fixture>): ReturnType<typeof fixture> {
  return rows.map(row => ({ ...row, fields: { ...row.fields, version: 2,
    sample_started_unix_ms: Date.parse(row.timestamp) - 1, checkout_in_use: 8,
    checkout_in_use_peak: 100, acquire_in_flight_peak: 640, peak_counts_valid: true, watermark_bins_json: '[0,32]' } }));
}

test('production v2 and general v3 preserve v1 judgement inputs', () => {
  const legacy = fixture();
  const v2 = v2Rows(legacy);
  const { version: v1Version, ...v1Inputs } = evaluate(legacy);
  const { version: v2Version, ...v2Inputs } = evaluate(v2);
  const v3 = v2.map(row => ({ ...row, fields: { ...row.fields, version: 3, pool: 'general' } }));
  const { version: v3Version, ...v3Inputs } = evaluate(v3);
  assert.deepEqual(v2Inputs, v1Inputs);
  assert.deepEqual(v3Inputs, v1Inputs);
  assert.deepEqual([v1Version, v2Version, v3Version], [1, 2, 3]);
  assert.equal(parseProductionPoolLine(JSON.stringify(legacy[0]))?.fields.version, 1);
  assert.equal(parseProductionPoolLine(JSON.stringify(v2[0]))?.fields.version, 2);
  const extraV1 = { ...legacy[0], fields: { ...legacy[0].fields, checkout_in_use: 0 } };
  assert.equal(parseProductionPoolLine(JSON.stringify(extraV1)), undefined);
  const falseType = { ...v2[0], fields: { ...v2[0].fields, peak_counts_valid: 'true' } };
  assert.equal(parseProductionPoolLine(JSON.stringify(falseType)), undefined);
  assert.match(evaluate([legacy[0], ...v2.slice(1)]).reasons.join(), /Mixed pool_stats versions/);
  assert.match(evaluate([v2[0], ...v3.slice(1)]).reasons.join(), /Mixed pool_stats versions/);
  const parseFields = (fields: Record<string, unknown>) =>
    parseProductionPoolLine(JSON.stringify({ timestamp: v3[0].timestamp, fields }));
  assert.equal(parseFields(v3[0].fields)?.pool, 'general');
  for (const pool of [undefined, 'unknown', 3]) {
    assert.equal(parseFields({ ...v3[0].fields, pool }), undefined);
  }
  assert.equal(parseFields({ ...v2[0].fields, pool: 'general' }), undefined);
  for (const pool of ['send_preflight', 'send_admitted']) {
    const other = { ...v3[0], fields: { ...v3[0].fields, pool } };
    assert.equal(parseFields(other.fields)?.pool, pool);
    const missing = pool === 'send_preflight' ? 'send_admitted' : 'send_preflight';
    assert.deepEqual(evaluateSplit([v3[0], other, ...v3.slice(1)]).reasons, [missing + ': Missing pool_stats lines']);
  }
  v2[4].fields.sample_sequence = 1;
  assert.match(evaluate(v2).reasons.join(), /restart/);
});

const pilotPools = ['general', 'send_preflight', 'send_admitted'] as const;
type PilotPool = typeof pilotPools[number];
function pilotStream(pool: PilotPool, activePool?: PilotPool): ReturnType<typeof fixture> {
  return v2Rows(fixture(pool === activePool ? [1000] : [])).map(row => ({
    ...row, fields: { ...row.fields, version: 3, pool },
  }));
}
const pilotReasons = (rows: ReturnType<typeof fixture>) =>
  pilotPoolReasons(rows.map(row => JSON.stringify(row)), from, to, 'split', retained);

for (const missing of pilotPools) {
  test('pilot rejects a missing v3 ' + missing + ' stream', () => {
    const remaining = pilotPools.filter(pool => pool !== missing);
    const activePool = remaining[0];
    assert.deepEqual(pilotReasons(pilotPools.flatMap(pool => pilotStream(pool, activePool))), []);
    assert.deepEqual(pilotReasons(remaining.flatMap(pool => pilotStream(pool, activePool))),
      [missing + ': Missing pool_stats lines']);
  });
}

test('pilot rejects mixed pool_stats versions across streams', () => {
  const rows = pilotPools.flatMap(pool => pilotStream(pool, 'send_admitted'));
  assert.deepEqual(pilotReasons([...rows, ...v2Rows(fixture())]), ['Mixed pool_stats versions']);
});

test('pilot rejects three complete v3 streams with zero acquisitions', () => {
  assert.deepEqual(pilotReasons(pilotPools.flatMap(pool => pilotStream(pool))),
    ['Zero acquisitions in measurement window']);
});

const splitWaits = {
  general: Array(100).fill(1000),
  send_preflight: [...Array(93).fill(5000), ...Array(4).fill(10000), ...Array(3).fill(100000)],
  send_admitted: [...Array(92).fill(5000), ...Array(7).fill(25000), 50000],
} satisfies Record<PilotPool, number[]>;

function splitRows() {
  const active = {
    general: (i: number) => i === 0 ? 7 : i === 10 ? 21 : 11,
    send_preflight: (i: number) => i === 0 ? 12 : 8,
    send_admitted: () => 5,
  };
  return pilotPools.map((pool, index) => v2Rows(fixture(splitWaits[pool], active[pool])).map((row, i) => {
    row.fields.version = 3;
    row.fields.pool = pool;
    const factor = index + 1;
    const errors = ['timeout', 'closed', 'io', 'database', 'other', 'cancelled'];
    for (const [errorIndex, error] of errors.entries()) {
      row.fields['acquire_' + error] = i * factor * (errorIndex + 1);
    }
    row.fields.acquire_success = i * (100 - 21 * factor);
    return row;
  }));
}

function assertSplitNotEvaluated(rows: ReturnType<typeof fixture>, reason: RegExp) {
  const result = evaluateSplit(rows);
  assert.match(result.reasons.join(), reason);
  assert.deepEqual(result.evidence, {});
  assert.ok(poolRows(result).every(row => row.status === 'NOT EVALUATED'));
}

test('formal split pools merge wait buckets and sum aligned occupancy and outcomes', () => {
  const streams = splitRows();
  // The 285th of 300 waits is in the 5 ms bucket and the 297th is in the 50 ms bucket.
  // The only total over 24 is 34 at tick 10. The preflight peak is at tick 0.
  const result = evaluateSplit(streams[0].flatMap((_, i) => streams.map(stream => stream[i])));
  assert.deepEqual(result.reasons, []);
  assert.equal(result.version, 3);
  assert.deepEqual(result.window, { baseline: from, end: to, samples: 21, acquisitions: 6000 });
  assert.deepEqual(result.evidence, {
    'pool.p95': 5, 'pool.p99': 50, 'pool.activeP95': 24, 'pool.peak': 34,
    'pool.timeouts': 120, 'pool.acquire_timeout': 120, 'pool.acquire_success': 3480,
    'pool.acquire_closed': 240, 'pool.acquire_io': 360, 'pool.acquire_database': 480,
    'pool.acquire_other': 600, 'pool.acquire_cancelled': 720,
  });
});

test('formal split requires acquisitions across the app', () => {
  const evaluateActivePool = (activePool?: PilotPool) =>
    evaluateSplit(pilotPools.flatMap(pool => pilotStream(pool, activePool)));
  const result = evaluateActivePool('send_admitted');
  assert.deepEqual(result.reasons, []);
  assert.equal(result.window?.acquisitions, 20);
  assert.equal(result.evidence['pool.p95'], 1);
  assert.deepEqual(evaluateActivePool().reasons, ['Zero acquisitions in measurement window']);
});

for (const [index, pool] of pilotPools.entries()) {
  test('formal split NOT EVALUATED without ' + pool, () => {
    assertSplitNotEvaluated(splitRows().filter((_, i) => i !== index).flat(),
      new RegExp('^' + pool + ': Missing pool_stats lines$'));
  });
}

function poolLayoutTrees(t: TestContext) {
  const source = mkdtempSync(tmpdir() + '/dm-formal-pool-layout-');
  t.after(() => rmSync(source, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', ['-C', source, ...args], { encoding: 'utf8' }).trim();
  git('init', '--quiet', '--object-format=sha1');
  mkdirSync(source + '/server/src/database/pool', { recursive: true });
  writeFileSync(source + '/server/src/database/pool/legacy.rs', 'legacy pool source');
  git('add', 'server');
  const single = git('write-tree');
  writeFileSync(source + '/server/src/database/pool/split.rs', 'split pool source');
  git('add', 'server');
  const split = git('write-tree');
  const directory = source + '/attempt';
  mkdirSync(directory);
  return { source, single, split, directory };
}

test('pool layout comes from the pinned tree and fails closed when the SHA is unavailable', async t => {
  const { source, single, split, directory } = poolLayoutTrees(t);
  assert.equal(readExpectedPoolLayout(directory), undefined);
  await recordExpectedPoolLayout(execute, source, single, directory);
  const layout = readExpectedPoolLayout(directory);
  assert.equal(layout, 'single');
  const rows = fixture();
  assert.deepEqual(productionPoolEvidence(rows.map(row => JSON.stringify(row)), from, to, layout, retained), evaluate(rows));

  await recordExpectedPoolLayout(execute, source, split, directory);
  assert.equal(readExpectedPoolLayout(directory), 'split');
  await recordExpectedPoolLayout(execute, source, 'a'.repeat(40), directory);
  assert.equal(readExpectedPoolLayout(directory), undefined);
});

test('formal split NOT EVALUATED when both send streams are lost', async t => {
  const { source, split, directory } = poolLayoutTrees(t);
  await recordExpectedPoolLayout(execute, source, split, directory);
  const layout = readExpectedPoolLayout(directory);
  assert.equal(layout, 'split');

  const streams = pilotPools.map(pool => v2Rows(fixture([1000], () => pool === 'general' ? 24 : 1))
    .map(row => ({ ...row, fields: { ...row.fields, version: 3, pool } })));
  const [general] = streams;
  const occupancy = (result: ReturnType<typeof evaluate>) => poolRows(result).find(row => row.budget === 'pool.activeP95');
  const complete = evaluateSplit(streams.flat());
  assert.equal(occupancy(complete)?.value, 26);
  assert.equal(occupancy(complete)?.status, 'FAIL');
  assert.equal(occupancy(evaluate(general))?.value, 24);
  assert.equal(occupancy(evaluate(general))?.status, 'PASS');

  const result = productionPoolEvidence(general.map(row => JSON.stringify(row)), from, to, layout, retained);
  assert.deepEqual(result.reasons, ['send_preflight, send_admitted: Missing pool_stats lines']);
  assert.deepEqual(result.evidence, {});
  assert.ok(poolRows(result).every(row => row.status === 'NOT EVALUATED'));
});

test('formal budgets require a known layout matching the retained streams', () => {
  const rows = splitRows().flat();
  assert.match(evaluate(rows).reasons.join(), /^send_preflight: Unexpected stream for single pool layout$/);
  const result = productionPoolEvidence(rows.map(row => JSON.stringify(row)), from, to, undefined, retained);
  assert.deepEqual(result.reasons, ['Missing or invalid expected pool layout']);
  assert.ok(poolRows(result).every(row => row.status === 'NOT EVALUATED'));
});

test('formal split NOT EVALUATED on a restart in one pool', () => {
  const streams = splitRows();
  streams[1][10].fields.sample_sequence = 1;
  assertSplitNotEvaluated(streams.flat(), /^send_preflight: .*restart/);
});

test('formal split names the stream with invalid coverage', () => {
  const streams = splitRows();
  streams[0][10].fields.coverage = 'requests_only';
  assertSplitNotEvaluated(streams.flat(), /^general: Unsupported coverage/);
});

function shiftSample(stream: ReturnType<typeof fixture>, index: number, offset: number) {
  stream[index].timestamp = new Date(from + index * 1000 + offset).toISOString();
  stream[index].fields.sample_elapsed_ms = 1000 + offset;
  if (stream[index + 1]) stream[index + 1].fields.sample_elapsed_ms = 1000 - offset;
}

test('formal split accepts 100 ms of skew and rejects 101 ms between any two pools', () => {
  const streams = splitRows();
  shiftSample(streams[1], 10, 50);
  shiftSample(streams[2], 10, -50);
  assert.deepEqual(evaluateSplit(streams.flat()).reasons, []);
  shiftSample(streams[2], 10, -51);
  assertSplitNotEvaluated(streams.flat(), /Misaligned pool samples.*101 ms.*maximum 100 ms/);
});

test('formal split includes ticks straddling both core boundaries with unchanged deltas', () => {
  const streams = splitRows();
  const aligned = evaluateSplit(streams.flat());
  shiftSample(streams[1], 0, -5);
  shiftSample(streams[2], 0, 5);
  shiftSample(streams[1], 20, 5);
  shiftSample(streams[2], 20, -5);
  assert.deepEqual(evaluateSplit(streams.flat()), {
    ...aligned, window: { baseline: from - 5, end: to + 5, samples: 21, acquisitions: 6000 },
  });
});

test('formal split uses the same baseline tick and excludes a skewed pool’s fast warm-up waits', () => {
  const streams = pilotPools.map(pool => pilotStream(pool));
  const preflight = streams[1];
  for (const [i, row] of preflight.entries()) {
    const fast = i === 0 ? 0 : 20 + Math.min(i - 1, 18);
    const slow = i === 20 ? 1 : 0;
    row.fields.wait_count = row.fields.acquire_success = fast + slow;
    for (const edge of waitEdges) row.fields[`wait_le_${edge}_us`] = (edge >= 1000 ? fast : 0) + (edge >= 25000 ? slow : 0);
  }
  shiftSample(preflight, 1, 5);
  const result = evaluateSplit(streams.flat(), from + 1000);
  assert.deepEqual(result.reasons, []);
  assert.deepEqual(result.window, { baseline: from + 1000, end: to, samples: 20, acquisitions: 19 });
  assert.equal(result.evidence['pool.p95'], 25);
  assert.equal(poolRows(result).find(row => row.budget === 'pool.p95')?.status, 'FAIL');
});

test('formal split rejects two ticks in one alignment group', () => {
  const streams = splitRows();
  for (const stream of streams) shiftSample(stream, 10, 950);
  assertSplitNotEvaluated(streams.flat(), /Misaligned pool samples.*exactly one sample per pool/);
});

test('formal split rejects an intermediate wait histogram whose last bucket exceeds its count', () => {
  const streams = splitRows();
  const fields = streams[0][10].fields;
  for (const edge of waitEdges.filter(edge => edge >= 1000)) fields[`wait_le_${edge}_us`] = Number(fields.wait_count) + 1;
  assertSplitNotEvaluated(streams.flat(), /^general: Inconsistent cumulative wait histogram at sample_sequence 11$/);
  assert.deepEqual(pilotReasons(streams.flat()), []);
});

test('formal single and split reject decreasing buckets in an intermediate occupancy histogram', () => {
  const single = fixture();
  const streams = splitRows();
  for (const rows of [single, streams[1]]) rows[10].fields.occupancy_le_64 = Number(rows[10].fields.occupancy_count) + 1;
  assert.match(evaluate(single).reasons.join(), /^Inconsistent cumulative occupancy histogram at sample_sequence 11$/);
  assertSplitNotEvaluated(streams.flat(), /^send_preflight: Inconsistent cumulative occupancy histogram at sample_sequence 11$/);
});

test('formal split rejects an unknown pool and mixed versions', () => {
  const streams = splitRows();
  assertSplitNotEvaluated([...streams.flat(), fixture()[0]], /^Mixed pool_stats versions$/);
  const unknown = streams[0].map(row => ({ ...row, fields: { ...row.fields, pool: 'unknown' } }));
  assertSplitNotEvaluated([...streams.flat(), ...unknown], /^Invalid pool_stats version, exact field set, types or timestamp$/);
});

test('formal split and single pool with identical values fail the same budgets', () => {
  const split = evaluateSplit(splitRows().flat());
  const single = fixture(Object.values(splitWaits).flat(), i => i === 10 ? 34 : 24);
  for (const row of single) {
    row.fields.idle = Math.max(0, Number(row.fields.idle));
    row.fields.acquire_timeout = (Number(row.fields.sample_sequence) - 1) * 6;
  }
  const singleResult = evaluate(single);
  assert.deepEqual(split.reasons, []);
  assert.deepEqual(singleResult.reasons, []);
  assert.deepEqual(poolRows(split), poolRows(singleResult));
  assert.deepEqual(poolRows(split).filter(row => row.status === 'FAIL').map(row => row.budget),
    ['pool.peak', 'pool.timeouts']);
});
