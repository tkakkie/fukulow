import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyLog, readLogLine } from './revocation-holds-log.ts';

test('notice permit logs preserve fixed caller counters and ignore malformed or off-target events', () => {
  const log = emptyLog();
  const fields: Record<string, unknown> = {
    event: 'notice_permit_sample', server_ms: 250.5, permits_total: 0,
    all_pass_in_flight: 0, all_pass_statements: 0, all_pass_us_total: 0,
  };
  for (const tag of ['retry', 'handoff', 'publish', 'revoked', 'scoped']) {
    for (const field of ['waiting', 'holding', 'holding_checked_out', 'granted', 'wait_abandoned', 'wait_count',
      'wait_granted_us_total', 'wait_abandoned_us_total', 'hold_us_total', 'pool_wait_us_total', 'statement_us_total']) {
      fields[`${tag}.${field}`] = 0;
    }
    for (const ms of [1, 5, 10, 50, 100, 250, 500, 1000, 2500, 5000]) fields[`${tag}.wait_le_${ms}_ms`] = 0;
  }
  for (const tag of ['retry', 'handoff']) {
    fields[`${tag}.deadline_exits_before_attempt`] = 0;
    fields[`${tag}.deadline_exits_after_attempt`] = 0;
  }

  const line = (fields: object, target = 'fukulow_revocation_measurement') => JSON.stringify({ target, fields });
  readLogLine(log, line(fields), 500);
  assert.equal(log.permits[0].permits_total, 0);
  Object.assign(fields, {
    server_ms: 500.5, permits_total: 9, all_pass_in_flight: 1, 'retry.holding': 8,
    'publish.holding': 1, 'retry.wait_abandoned': 2, 'retry.deadline_exits_before_attempt': 1,
  });
  readLogLine(log, line(fields), 501);
  assert.equal(log.permits[1].retry.holding, 8);
  assert.equal(log.permits[1].publish.holding, 1);
  assert.equal(log.permits[1].retry.wait_abandoned, 2);
  assert.equal(log.permits[1].retry.deadline_exits_before_attempt, 1);
  assert.equal(log.permits[1].all_pass_in_flight, 1);
  for (const malformed of ['null', '{', line(fields, 'fukulow'), line({ ...fields, server_ms: '500' }),
    line({ ...fields, 'retry.holding': -1 }), line({ ...fields, 'retry.wait_le_1_ms': undefined })]) {
    readLogLine(log, malformed, 502);
  }
  assert.equal(log.permits.length, 2);
  assert.deepEqual(log.malformedPermitTimes, [null, 500.5, 500.5]);
  readLogLine(log, line({ event: 'revocation_holds_sample', server_ms: 501, active_holds: 3, high_water_mark: 4, retry_attempts: 12 }), 503);
  assert.deepEqual(log.holds, [{ serverMs: 501, activeHolds: 3, highWaterMark: 4, retryAttempts: 12 }]);
});

test('admission log keeps the last cumulative value per kind and ignores malformed events', () => {
  const log = emptyLog();
  const record = (kind: unknown, count: unknown, target = 'fukulow') =>
    readLogLine(log, JSON.stringify({ target, fields: { event: 'admission_rejected', kind, count } }), 1);
  record('send_channel', 2);
  record('send_channel', 3);
  record('send_reply', 1);
  record('watermark', 4);
  for (const fields of [[undefined, 0], ['', 0], ['send_channel', -1], ['send_channel', 1.5], ['send_channel', '4'], ['send_channel', 2 ** 53]]) {
    record(fields[0], fields[1]);
  }
  record('send_channel', 10, 'other');
  assert.deepEqual([...log.admissionRejected], [['send_channel', 3], ['send_reply', 1], ['watermark', 4]]);
});

test('revocation pool readers retain numeric legacy and general v3 inputs', async () => {
  const { numericLogFields } = await import('./pool-stats-schema.ts');
  const v1 = { event: 'pool_stats', version: 1, waiting: 5, in_use: 2, acquire_timeout: 0 };
  const v2 = { ...v1, version: 2, checkout_in_use: 0, checkout_in_use_peak: 20, acquire_in_flight_peak: 48,
    sample_started_unix_ms: 1, peak_counts_valid: true, watermark_bins_json: '[0,512]' };
  const v3 = { ...v2, version: 3, pool: 'general' };
  const log = emptyLog();
  for (const fields of [v1, v2, v3]) {
    readLogLine(log, JSON.stringify({ fields }), 123);
    const numeric = numericLogFields(fields);
    const { waiting, in_use, acquire_timeout } = numeric;
    assert.deepEqual({ waiting, in_use, acquire_timeout }, { waiting: 5, in_use: 2, acquire_timeout: 0 });
    assert.equal(numeric.peak_counts_valid, undefined);
    assert.equal(numeric.watermark_bins_json, undefined);
    assert.deepEqual(log.pool.at(-1)?.fields, numeric);
  }
  for (const fields of [{ ...v3, pool: 'send_admitted' }, { ...v3, pool: 'unknown' },
    { ...v2, version: 3 }, { ...v2, pool: 'general' }]) {
    readLogLine(log, JSON.stringify({ fields }), 124);
  }
  assert.equal(log.pool.length, 3);
});
