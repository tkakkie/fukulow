import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import { org, uuid } from '../seed.ts';
import { names } from './cluster.ts';
import { options } from './options.ts';
import { send } from './send.ts';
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
  assert.ok(dockerArgs.includes(`THROUGHPUT_CHANNEL_IDS=${JSON.stringify(sendIds)}`));
  const raw = gunzipSync(readFileSync(join(out, 'w1-k6-metrics', 'points.json.gz'))).toString('utf8');
  assert.deepEqual(raw.split('\n').map(line => JSON.parse(line)), points);
});
