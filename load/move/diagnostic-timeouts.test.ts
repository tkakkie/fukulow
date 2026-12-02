import assert from 'node:assert/strict';
import test from 'node:test';
import { channelUtilisation, sendTimeoutState } from './diagnostic-timeouts.ts';

const timeout = (at: number) => ({ at, id: 'sampled' });
const evidence = {
  clientTimeouts: 2, timeouts: [{ at: 22_000, id: 'other' }, timeout(11_000)],
  waits: [{ at: 14_000, us: 12_000_000, interrupted: false, diagnosticId: 'sampled' }],
  window: { start: 0, end: 35_000 }, collectorFault: false, comparableClocks: true, clockAllowanceMs: 100,
};

test('one timeout is matched to the sampled live wait and the other remains unmatched', () => {
  assert.deepEqual(sendTimeoutState(evidence), { state: 'client timeout, server work continued',
    clientTimeouts: 2, longWaits: 1, matches: [{ id: 'sampled', timeoutAtMs: 11_000, waitStartMs: 2_000, waitEndMs: 14_000 }], collectorFault: false });
  const twoWaits = [...evidence.waits, { at: 15_000, us: 12_000_000, interrupted: false, diagnosticId: 'sampled' }];
  assert.equal(sendTimeoutState({ ...evidence, waits: twoWaits }).matches.length, 1);
});

test('timeouts require the same ID and a temporal match to a finished wait over 10 seconds and a reconciled timestamp', () => {
  const input = { ...evidence, clientTimeouts: 1 };
  const variants = [
    { timeouts: [{ at: 11_000, id: 'wrong-id' }] },
    { timeouts: [timeout(14_000)] },
    { timeouts: [timeout(12_101)] },
    { timeouts: [timeout(1_000)] },
    { timeouts: [timeout(11_000)], waits: [{ at: 14_000, us: 10_000_000, interrupted: false, diagnosticId: 'sampled' }] },
    { timeouts: [timeout(11_000)], waits: [{ at: 14_000, us: 12_000_000, interrupted: true, diagnosticId: 'sampled' }] },
    { timeouts: [timeout(11_000)], window: { start: 0, end: 13_000 } },
    { timeouts: [timeout(11_000)], comparableClocks: false },
    {},
  ];
  for (const variant of variants) {
    const result = sendTimeoutState({ ...input, ...variant });
    assert.equal(result.state, 'client timeout, server continuation unconfirmed');
    assert.equal(result.matches.length, 0);
  }
});

test('collector faults, zero timeouts and missing timeout evidence have distinct states', () => {
  assert.equal(sendTimeoutState({ ...evidence, clientTimeouts: 1, collectorFault: true }).state, 'collector fault');
  assert.equal(sendTimeoutState({ ...evidence, clientTimeouts: 0, timeouts: [] }).state, 'no client timeout');
  assert.equal(sendTimeoutState({ ...evidence, clientTimeouts: null, timeouts: [] }).state, 'unavailable');
});

test('utilisation uses offered rate and microseconds against one permit, including zero and missing medians', () => {
  assert.deepEqual(channelUtilisation(250, 3_000),
    { offeredPerSecond: 250, admittedWorkP50Us: 3_000, permits: 1, fraction: 0.75 });
  assert.equal(channelUtilisation(250, 4_000).fraction, 1);
  assert.equal(channelUtilisation(250, 8_000).fraction, 2);
  assert.equal(channelUtilisation(250, 0).fraction, 0);
  assert.equal(channelUtilisation(0, 3_000).fraction, 0);
  assert.equal(channelUtilisation(250, null).fraction, null);
});
