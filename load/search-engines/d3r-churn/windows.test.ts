import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { org } from '../seed.ts';
import { names } from './cluster.ts';
import { options } from './options.ts';
import { sends } from './windows.ts';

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
  await assert.rejects(sends(names(), {pg: image, app: image, k6: image}, args, ''),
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
  const {result} = await sends(names(), {pg: image, app: image, k6: image}, args, '');
  assert.equal(result.accepted, 1);
  const end = JSON.parse(readFileSync(join(out, 'w1-send-end.json'), 'utf8'));
  assert.ok(end.wallMs >= wall && end.wallMs <= Date.now());
  assert.ok(end.monotonicMs >= mono && end.monotonicMs <= performance.now());
});
