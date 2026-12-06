import assert from 'node:assert/strict';
import test from 'node:test';
import { stageCoverage, summarizeStages } from './pool-before-after-diagnostic-coverage.ts';
import { parseAppLog } from './pool-before-after-diagnostic-logs.ts';

const timestamp = '2026-12-05T00:00:00.000Z';
const at = Date.parse(timestamp);
const wait = {
  wait_le_100_us:1,wait_le_500_us:2,wait_le_1000_us:3,wait_le_5000_us:3,wait_le_10000_us:4,
  wait_le_25000_us:4,wait_le_50000_us:4,wait_le_100000_us:4,wait_le_500000_us:4,wait_le_1000000_us:4,
  wait_le_5000000_us:4,wait_count:4,
};
const pool = (name: string, count: number) => ({event:'pool_stats',version:3,pool:name,...wait,wait_count:count,
  checkout_in_use_peak:6,acquire_in_flight_peak:7,sample_started_unix_ms:at});
const fixtures = [
  {event:'channel_list_admission',version:1,...wait,running_peak:3,waiting_peak:2,
    admitted_immediate:8,admitted_after_wait:2,cancelled_waiters:1,granted_then_dropped:0,expired:1},
  pool('general',8),pool('send_admitted',9),pool('send_preflight',10),
  {event:'admission_rejected',kind:'password',count:2},
  {event:'admission_rejected',kind:'send_preparation',count:3},
  {event:'work_deadline_expired',operation:'send'},
];
const logs = fixtures.map(fields => timestamp+' '+JSON.stringify({target:'fukulow',fields}));
const expectedStages = {
  send:['channelLaneWait','preparation','globalAdmissionWait','writerPoolCheckoutWait','admittedTransactionHold'],
  channelList:['listAdmissionWait','dbCheckoutWait','listSqlHold'],
  signIn:['passwordAdmissionWait','hashTime','dbCheckoutWait','transactionHold'],
};

test('every flow stage in both arms declares a parsed signal or a reason', () => {
  for (const arm of ['A','B'] as const) {
    const parsed = logs.flatMap(line => parseAppLog(line,arm) ?? []);
    assert.deepEqual(Object.keys(stageCoverage[arm]),Object.keys(expectedStages));
    for (const [flow,stages] of Object.entries(stageCoverage[arm])) {
      assert.deepEqual(Object.keys(stages),expectedStages[flow as keyof typeof expectedStages]);
      for (const coverage of Object.values(stages)) {
        if (coverage.status === 'not available') {
          assert.ok(coverage.reason.length);
          continue;
        }
        const {event,pool,version,fields} = coverage.source;
        const row = parsed.find(row => row.event === event && row.fields.pool === pool && row.fields.version === version);
        assert.ok(row,`Missing parser event for ${arm} ${flow}: ${event} ${pool ?? ''}`);
        for (const field of fields) assert.equal(typeof row.fields[field],'number',field);
        assert.ok(coverage.scope.length);
      }
    }
  }
});

test('stage telemetry leaves unavailable stages nonnumeric and copies only documented observations', () => {
  const parsed = logs.flatMap(line => parseAppLog(line,'A') ?? []);
  for (const arm of ['A','B'] as const) {
    // Use the same observed signals for both arms to ensure the coverage table gates values.
    const summary = JSON.parse(JSON.stringify(summarizeStages(arm,parsed,at,at)));
    for (const [flow,stages] of Object.entries(stageCoverage[arm])) {
      for (const [stage,coverage] of Object.entries(stages)) {
        if (coverage.status === 'not available') assert.equal(summary[flow][stage],'not available');
        else assert.equal(summary[flow][stage].status,'available');
      }
    }
    if (arm === 'A') {
      assert.equal(summary.send.writerPoolCheckoutWait.samples[0].fields.wait_count,9);
      assert.equal(summary.channelList.listAdmissionWait.samples[0].fields.waiting_peak,2);
      assert.equal(summary.channelList.dbCheckoutWait.samples[0].fields.wait_count,8);
      assert.deepEqual(summary.signIn.dbCheckoutWait,summary.channelList.dbCheckoutWait);
    }
  }
  assert.deepEqual(summarizeStages('A',parsed,at+1,at+2),summarizeStages('A'));
});
