import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parseTraffic, prepareTraffic, waitForK6 } from './traffic.ts';
import { decodeBody } from './bodies.ts';

const base = {attempted: 10, iterations: 10, accepted: 10, acceptedInWindow: 9, ackCount: 10, p50: 0, p95: 10, p99: 20};
const log = (values: object) => 'STAGE_W_RESULT ' + JSON.stringify(values);

test('k6 mounts the shared bodies file outside the read-only directory mounts', async () => {
  const out = mkdtempSync(join(tmpdir(), 'stage-w-traffic-'));
  try {
    const dir = join(out, 'cell');
    const bodies = join(out, 'bodies.json');
    mkdirSync(dir, {mode: 0o700});
    writeFileSync(bodies, '["body"]');
    const stop = new Error('stop before starting Docker');
    const resources = {
      owner: '', assertOwned() {}, removeContainer() {}, async close() {},
      async create(kind: string, args: string[]) {
        assert.equal(kind, 'container');
        const mounts = args.flatMap((arg, i) => arg === '--mount' ? [args[i + 1]] : []);
        assert.equal(mounts.length, 3);
        assert.ok(mounts.some(mount => mount.endsWith(',target=/work,readonly')));
        assert.ok(mounts.includes(`type=bind,source=${dir},target=/inputs,readonly`));
        assert.ok(mounts.includes(`type=bind,source=${bodies},target=/bodies.json,readonly`));
        assert.equal(statSync(join(dir, 'send.json')).mode & 0o777, 0o600);
        throw stop;
      },
    };
    await assert.rejects(prepareTraffic(resources, 'network', dir, bodies,
      {organization: 'org', channels: ['channel'], token: 'test', rate: 1, seconds: 1}, () => {}, AbortSignal.timeout(1_000)), stop);
  } finally {
    rmSync(out, {recursive: true, force: true});
  }
});

test('ACK metrics require real percentile samples, complete iterations and witnessed or reconciled drops', () => {
  assert.equal(parseTraffic(log(base), 10).dropped, 0);
  assert.equal(parseTraffic(log({...base, dropped: 1}), 11).dropped, 1);
  assert.throws(() => parseTraffic(log(base), 11), /drops/);
  assert.throws(() => parseTraffic('', 10), /missing/);
  assert.throws(() => parseTraffic(log({...base, iterations: 9}), 10), /unsettled/);
  assert.throws(() => parseTraffic(log({...base, p50: undefined}), 10), /quantiles/);
  assert.throws(() => parseTraffic(log({...base, p99: NaN}), 10), /quantiles/);
  assert.throws(() => parseTraffic(log({...base, ackCount: 0}), 10), /ACKs/);
});

test('k6 can schedule one extra iteration at the window boundary', () => {
  const boundary = {...base, attempted: 11, iterations: 11, accepted: 11, ackCount: 11};
  assert.equal(parseTraffic(log(boundary), 10).accepted, 11);
  assert.equal(parseTraffic(log({...base, dropped: 1}), 10).dropped, 1);
  assert.throws(() => parseTraffic(log({...boundary, dropped: 1}), 10), /offered count/);
});

test('Phase A TSV uses the original body column and escape decoding', () => {
  assert.equal(decodeBody('a\tb\tc\td\te\tf\t甲\\n乙\\t丙\\\\丁\tstamp'), '甲\n乙\t丙\\丁');
  assert.throws(() => decodeBody('missing'), /missing/);
});

test('k6 paused flag alone does not establish readiness to sample', async () => {
  const phases = [1, 3, 4];
  await waitForK6('http://unused', AbortSignal.timeout(2_000), async () => Response.json({
    data: {attributes: {status: phases.shift(), paused: true, running: false, stopped: false}},
  }));
  assert.deepEqual(phases, []);
  await assert.rejects(waitForK6('http://unused', AbortSignal.timeout(2_000), async () => Response.json({
    data: {attributes: {status: 7, paused: false, running: true, stopped: false}},
  })), /left the startup gate/);
});
