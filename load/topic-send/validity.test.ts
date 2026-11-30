import test from 'node:test';
import assert from 'node:assert/strict';
import { cell, drop, rejection, sample } from './test-fixture.ts';
import { edgeBacklog, validity } from './validity.ts';

test('S1 rejects M admission saturation, queue-full and drops while retaining X and S2', () => {
  for (const input of [drop(), rejection(), { ...sample(), channelQueueFull: 1, serverRejected: 1 }]) {
    assert.match(validity(cell('M'), input).join(), /baseline saturated/);
    assert.deepEqual(validity(cell('M', 'S2'), input), []);
    for (const arm of ['TE', 'TN', 'R'] as const) assert.deepEqual(validity(cell(arm), input), []);
  }
});

test('only M at S1 invalidates strictly over 1% backlog on either edge', () => {
  for (const edge of [0, 1]) for (const field of ['inFlight', 'queued'] as const) {
    const s = sample();
    s.edges[edge][field] = 75;
    assert.equal(edgeBacklog(s), false);
    assert.deepEqual(validity(cell('M'), s), []);
    s.edges[edge][field]++;
    assert.equal(edgeBacklog(s), true);
    assert.match(validity(cell('M'), s).join(), /M edge backlog above 1%/);
    assert.deepEqual(validity(cell('M', 'S2'), s), []);
    for (const arm of ['TE', 'TN', 'R'] as const) assert.deepEqual(validity(cell(arm), s), []);
  }
});

test('client timeouts, limiter 503, and throttling are invalid send outcomes', () => {
  for (const [status, error, timeout, reason] of [
    [429, 'send_rate_limited', 0, /send_rate_limited/],
    [503, 'send limiter unavailable', 0, /other than 201/],
    [0, '', 1, /other than 201/],
    [500, 'internal error', 0, /other than 201/],
  ] as const) {
    const s = rejection();
    s.serverRejected = s.channelQueueFull = 0;
    s.send.clientTimeouts = timeout;
    s.send.responses[1] = { status, error, count: 1 };
    assert.match(validity(cell('TN'), s).join(), reason);
  }
});

test('drain end rejects any k6 lane in flight, server-tagged send, reservation or permit', () => {
  for (const field of ['client', 'tagged', 'queued', 'held'] as const) {
    const s = sample();
    s.drain[field] = 1;
    assert.match(validity(cell('R'), s).join(), /unfinished at drain end/);
  }
});

test('both inclusive coverage edges and a confirmed server window are required', () => {
  for (const value of [7425, 7575]) assert.deepEqual(validity(cell('R'), { ...sample(), timed201: value }), []);
  for (const value of [7424, 7576]) assert.match(validity(cell('R'), { ...sample(), timed201: value }).join(), /coverage/);
  assert.match(validity(cell('R'), { ...sample(), hookConfirmed: false }).join(), /unconfirmed/);
  assert.match(validity(cell('R'), { ...sample(), vuCeiling: true }).join(), /VU-ceiling/);
  assert.match(validity(cell('R'), { ...sample(), serverRejected: 4 }).join(), /contradictory server admission/);
});

test('read thresholds are inclusive at 0.1% failed and 2% below schedule', () => {
  const s = sample();
  Object.assign(s.channels, { attempted: 29400, accepted: 29371, dropped: 600,
    responses: [{ status: 200, count: 29371, error: '' }, { status: 503, count: 29, error: 'unavailable' }] });
  assert.deepEqual(validity(cell('TE'), s), []);
  s.channels.responses[0].count--;
  s.channels.responses[1].count++;
  s.channels.accepted--;
  assert.match(validity(cell('TE'), s).join(), /non-2xx responses above 0.1%/);
  s.channels.attempted--;
  s.channels.responses[0].count--;
  s.channels.accepted--;
  assert.match(validity(cell('TE'), s).join(), /more than 2% off scheduled rate/);
});
