import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { org, uuid } from '../seed.ts';
import { names } from './cluster.ts';
import { options } from './options.ts';
import { send, sendConfig } from './send.ts';
import { sends } from './windows.ts';

const sendIds = Array.from({length: 200}, (_, i) => uuid(30_000 + i));

test('a W1 sampling failure surfaces as the reason for cancelling the Send child', async t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-churn-send-test-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(out, {recursive: true});
  });
  const image = 'sha256:' + '0'.repeat(64);
  writeFileSync(join(out, 'docker'), `#!${process.execPath}
switch (process.argv[2]) {
  case 'exec':
    process.stdin.once('data', () => console.log('{}\\nD3R_QUERY_DONE'));
    break;
  case 'create':
    break;
  case 'inspect':
    console.log('${image}');
    break;
  case 'start':
    console.error('LOAD_MEASUREMENT_START');
    setTimeout(() => process.exit(42), 5000);
    break;
  default:
    process.exit(42);
}`, {mode: 0o755});
  process.env.PATH = out + ':' + path;
  const args = options(['--rehearsal', `--out=${out}`, `--app-image=${image}`]);
  await assert.rejects(sends(names(), {pg: image, app: image, k6: image}, args, '', sendIds),
    {message: 'Missing sample time or database size'});
});

test('the W1 Send-end marker records both clocks when the k6 marker arrives', async t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-churn-end-test-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(out, {recursive: true});
  });
  const image = 'sha256:' + '0'.repeat(64);
  writeFileSync(join(out, 'docker'), `#!${process.execPath}
switch (process.argv[2]) {
  case 'exec': process.stdin.resume(); break;
  case 'create': break;
  case 'inspect': console.log('${image}'); break;
  case 'start':
    console.error('LOAD_MEASUREMENT_START');
    console.error('LOAD_THROUGHPUT_START');
    console.error('LOAD_S1_ORGANIZATION ${org(1)}');
    console.error('LOAD_S1_ACCEPTED 00000000-0000-4000-a000-000000000001');
    console.error('LOAD_MEASUREMENT_END');
    break;
  default: process.exitCode = 42;
}
`, {mode: 0o755});
  process.env.PATH = out + ':' + path;
  const wall = Date.now(), mono = performance.now();
  const args = options(['--smoke', `--out=${out}`, `--app-image=${image}`]);
  const {result} = await sends(names(), {pg: image, app: image, k6: image}, args, '', sendIds);
  assert.equal(result.accepted, 1);
  assert.equal(result.dropTelemetry, undefined);
  assert.ok(!existsSync(join(out, 'w1-k6-metrics')));
  const end = JSON.parse(readFileSync(join(out, 'w1-send-end.json'), 'utf8'));
  assert.ok(end.wallMs >= wall && end.wallMs <= Date.now());
  assert.ok(end.monotonicMs >= mono && end.monotonicMs <= performance.now());
});

test('full W1 Sends mount a time-series artifact and pass the provisioned Channel IDs to k6', async t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-churn-k6-points-test-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(out, {recursive: true});
  });
  const image = 'sha256:' + '0'.repeat(64);
  const points = ['dropped_iterations', 'vus', 'vus_max'].map((metric, i) => ({type: 'Point', metric,
    data: {time: `2026-11-30T00:00:0${i}.000Z`, value: i + 1, tags: {scenario: 'step_1'}}}));
  writeFileSync(join(out, 'docker'), `#!${process.execPath}
const {readFileSync, writeFileSync} = require('node:fs');
const {gzipSync} = require('node:zlib');
const argsFile = ${JSON.stringify(join(out, 'docker-create.json'))};
switch (process.argv[2]) {
  case 'create': writeFileSync(argsFile, JSON.stringify(process.argv.slice(3))); break;
  case 'inspect': console.log('${image}'); break;
  case 'start': {
    const args = JSON.parse(readFileSync(argsFile, 'utf8'));
    const mount = args.find(arg => arg.endsWith(':/metrics'));
    if (mount && args[args.indexOf('--out') + 1] === 'json=/metrics/points.json.gz') {
      writeFileSync(mount.slice(0, -':/metrics'.length) + '/points.json.gz',
        gzipSync(${JSON.stringify(points.map(point => JSON.stringify(point)).join('\n'))}));
    }
    console.error('LOAD_MEASUREMENT_START');
    console.error('LOAD_THROUGHPUT_START');
    console.error('LOAD_MEASUREMENT_END');
    break;
  }
  default: process.exitCode = 42;
}
`, {mode: 0o755});
  process.env.PATH = out + ':' + path;
  const args = options(['--rehearsal', `--out=${out}`, `--app-image=${image}`]);
  await send(names(), {pg: image, app: image, k6: image}, args, sendIds, () => {}, new AbortController().signal);
  const dockerArgs = JSON.parse(readFileSync(join(out, 'docker-create.json'), 'utf8'));
  assert.ok(dockerArgs.includes('THROUGHPUT_VUS=100'));
  assert.ok(dockerArgs.includes('THROUGHPUT_MAX_VUS=100'));
  assert.ok(dockerArgs.includes(`THROUGHPUT_CHANNEL_IDS=${JSON.stringify(sendIds)}`));
  const raw = gunzipSync(readFileSync(join(out, 'w1-k6-metrics', 'points.json.gz'))).toString('utf8');
  assert.deepEqual(raw.split('\n').map(line => JSON.parse(line)), points);
});

test('W1 collects paired Docker CPU samples and reports peaks in the Send step and totals', async t => {
  const out = mkdtempSync(join(tmpdir(), 'd3r-churn-cpu-test-'));
  const path = process.env.PATH;
  t.after(() => {
    process.env.PATH = path;
    rmSync(out, {recursive: true});
  });
  const image = 'sha256:' + '0'.repeat(64);
  const bodyHash = 'a'.repeat(64);
  const resources = names();
  const {rates, seconds, ...settings} = sendConfig(false);
  const scenario = 'step_1';
  const tags = 'name:throughput_send,scenario:' + scenario;
  const trend = {values: {count: 1, med: 1, 'p(95)': 1, 'p(99)': 1}};
  const metrics = {
    ...Object.fromEntries(Object.entries({throughput_attempted: 1, throughput_accepted: 1,
      throughput_accepted_in_window: 1, throughput_429: 0, throughput_503: 0, throughput_other: 0,
      dropped_iterations: 1}).map(([key, count]) => [key + '{scenario:' + scenario + '}', {values: {count}}])),
    dropped_iterations: {values: {count: 1}},
    'http_req_duration{name:throughput_send}': trend, ['http_req_duration{' + tags + '}']: trend,
    ['http_reqs{' + tags + '}']: {values: {count: 1}},
    ['http_reqs{' + tags + ',status:0}']: {values: {count: 0}},
    ['http_reqs{' + tags + ',status:0,error_code:1050}']: {values: {count: 0}},
  };
  const throughput = {...settings, bodySha256: bodyHash, offered: 1, accepted: 1, steps: [
    {name: scenario, rate: rates[0], seconds, startSeconds: 0, attempted: 1, accepted: 1,
      acceptedInWindow: 1, rejected429: 0, rejected503: 0, otherErrors: 0, droppedIterations: 1},
  ]};
  const at = '2026-12-01T00:00:00Z';
  const table = {n_tup_ins: 0, n_tup_upd: 0, n_live_tup: 0, n_dead_tup: 0, n_ins_since_vacuum: 0,
    autovacuum_count: 0, autoanalyze_count: 0, last_autovacuum: null, last_autoanalyze: null,
    total_autovacuum_time: 0, total_autoanalyze_time: 0};
  const pg = {at, lsn: '0/0', dbBytes: 10, dbStatsReset: null, bytes: {heap: 1, lookup: 1},
    terms: table, messages: table, vacuum: [], checkpointer: {stats_reset: at, num_timed: 0,
      num_requested: 0, num_done: 0, buffers_written: 0, write_time: 0, sync_time: 0}};
  // Compress the scheduled PostgreSQL ticks and advance the wall clock at the final boundary.
  let clock = 0;
  t.mock.method(performance, 'now', () => clock += seconds * 1000);
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + (existsSync(join(out, 'ending')) ? seconds * 1000 : 0));
  writeFileSync(join(out, 'docker'), `#!${process.execPath}
const {existsSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const file = name => join(${JSON.stringify(out)}, name);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const until = async name => {
  for (let i = 0; i < 200 && !existsSync(file(name)); i++) await pause(20);
};
switch (process.argv[2]) {
  case 'create': break;
  case 'inspect': console.log('${image}'); break;
  case 'exec':
    require('node:readline').createInterface({input: process.stdin}).on('line', line => {
      if (line.endsWith('D3R_QUERY_DONE')) console.log(${JSON.stringify(JSON.stringify(pg) + '\nD3R_QUERY_DONE')});
    });
    break;
  case 'stats': {
    const [, stream, format, fields, app, db] = process.argv.slice(2);
    if (stream !== '--no-stream' || format !== '--format' || fields !== '{{.Name}}|{{.CPUPerc}}' ||
        app !== '${resources.app}' || db !== '${resources.server}') process.exit(42);
    if (!existsSync(file('first-stats'))) {
      writeFileSync(file('first-stats'), '');
      console.log(app + '|999%'); // Skip a poll with no DB row.
    } else {
      console.log(db + '|152.5%');
      console.log(app + '|12.25%');
      writeFileSync(file('paired-stats'), '');
    }
    break;
  }
  case 'start':
    void (async () => {
      console.error('LOAD_MEASUREMENT_START');
      await until('w1-k6-placement.json');
      console.error('LOAD_THROUGHPUT_START');
      await until('paired-stats');
      const point = {type: 'Point', metric: 'dropped_iterations',
        data: {time: new Date().toISOString(), value: 1, tags: {scenario: 'step_1'}}};
      writeFileSync(file('w1-k6-metrics/points.json.gz'), require('node:zlib').gzipSync(JSON.stringify(point)));
      await pause(100);
      console.error('LOAD_S1_ORGANIZATION ${org(1)}');
      console.error('LOAD_S1_ACCEPTED 00000000-0000-4000-a000-000000000001');
      writeFileSync(file('ending'), '');
      console.error('LOAD_MEASUREMENT_END');
      console.log(${JSON.stringify('LOAD_THROUGHPUT ' + JSON.stringify(throughput))});
      console.log(${JSON.stringify('LOAD_SUMMARY ' + JSON.stringify({metrics}))});
    })();
    break;
  default: process.exitCode = 42;
}
`, {mode: 0o755});
  process.env.PATH = out + ':' + path;
  const args = options(['--rehearsal', `--out=${out}`, `--app-image=${image}`]);
  const {result} = await sends(resources, {pg: image, app: image, k6: image}, args, bodyHash, sendIds,
    () => ({pid: 1, cgroup: '', affinity: [], cpuset: [], cpusetCgroup: ''}));
  for (const row of [result.step?.steps[0], result.step?.totals]) {
    assert.equal(row?.resources?.appCpuPeakPercent, 12.25);
    assert.equal(row?.resources?.dbCpuPeakPercent, 152.5);
    assert.equal(row?.resourcesMissing, undefined);
  }
  assert.equal(result.sustained, false);
  assert.equal(result.dropTelemetry?.artifact, 'w1-k6-series.json');
  assert.equal(result.dropTelemetry?.recordedDropped, 1);
  assert.equal(result.dropTelemetry?.summaryDropped, 1);
  assert.equal(result.dropTelemetry?.dropBuckets[0].dropped, 1);
  const loop = JSON.parse(readFileSync(join(out, 'w1-event-loop-delay.json'), 'utf8'));
  assert.equal(loop.cutoffMs, seconds * 1000);
  assert.ok(loop.histograms.length > 0);
  assert.ok(existsSync(join(out, 'w1-pg-diagnostics-stop.json')));
  const series = JSON.parse(readFileSync(join(out, 'w1-k6-series.json'), 'utf8'));
  assert.ok(series.buckets.some((row: {dropped_iterations: number}) => row.dropped_iterations === 1));
  assert.deepEqual(series.cpu.map(({appCpu, dbCpu}: {appCpu: number; dbCpu: number}) => [appCpu, dbCpu]), [[12.25, 152.5]]);
  assert.ok(!existsSync(join(out, 'w1-k6-metrics', 'points.json.gz')));
});
