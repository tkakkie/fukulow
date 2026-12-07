import assert from 'node:assert/strict';
import test from 'node:test';
import { parseTraffic } from './traffic.ts';
import { decodeBody } from './bodies.ts';

const base = {attempted: 10, iterations: 10, accepted: 10, acceptedInWindow: 9, ackCount: 10, p50: 0, p95: 10, p99: 20};
const log = (values: object) => 'STAGE_W_RESULT ' + JSON.stringify(values);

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

test('Phase A TSV uses the original body column and escape decoding', () => {
  assert.equal(decodeBody('a\tb\tc\td\te\tf\t甲\\n乙\\t丙\\\\丁\tstamp'), '甲\n乙\t丙\\丁');
  assert.throws(() => decodeBody('missing'), /missing/);
});
