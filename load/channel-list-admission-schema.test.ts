import assert from 'node:assert/strict';
import test from 'node:test';

import { parseChannelListAdmissionLine } from './channel-list-admission-schema.ts';
import { waits } from './pool-stats-schema.ts';

const timestamp = '2026-12-04T10:00:01.000Z';
const fields = {
  event: 'channel_list_admission', version: 1, interval_ms: 1000,
  sample_sequence: 1, sample_elapsed_ms: 1000, running_peak: 6, waiting_peak: 8,
  admitted_immediate: 10, admitted_after_wait: 2, cancelled_waiters: 1,
  granted_then_dropped: 1, expired: 1, wait_count: 5,
  ...Object.fromEntries(waits.map((key, index) => [key, index < 3 ? 0 : 5])),
};

test('parses Channel-list admission v1 using the app timestamp', () => {
  const line = JSON.stringify({ timestamp, fields });
  const expected = { at: Date.parse(timestamp), fields };
  assert.deepEqual(parseChannelListAdmissionLine(line), expected);
  assert.deepEqual(parseChannelListAdmissionLine(`2026-12-04T10:00:01.050Z ${line}`), expected);
});

test('rejects unrelated, malformed and incompatible Channel-list samples', () => {
  for (const patch of [
    { event: 'pool_stats' }, { version: 2 }, { running_peak: '6' }, { waiting_peak: -1 },
    { expired: 1.5 }, { admitted_after_wait: Number.MAX_SAFE_INTEGER + 1 },
    { org: 'extra field' }, { cancelled_waiters: undefined },
    { interval_ms: 10 }, { sample_sequence: 0 }, { wait_le_100_us: 9 }, { wait_count: 4 },
  ]) {
    assert.equal(parseChannelListAdmissionLine(JSON.stringify({ timestamp, fields: { ...fields, ...patch } })), undefined);
  }
  for (const input of ['junk', 'null', JSON.stringify({ timestamp: '2026-12-04', fields })]) {
    assert.equal(parseChannelListAdmissionLine(input), undefined);
  }
});
