import assert from 'node:assert/strict';
import test from 'node:test';
import { rehearsalPlan, seedBatches, seedScript } from './migration-rehearsal-plan.ts';
import { reportLabel, rehearsalMarkdown, sanityResult, type Report } from './migration-rehearsal-report.ts';
import { timedSql, transaction } from './migration-rehearsal-sql.ts';

test('fixed rehearsal sizes cover all Messages in bounded Channel batches', () => {
  for (const [size, messages, channels] of [
    ['1m', 1_000_000, 20], ['10m', 10_000_000, 200], ['50m', 50_000_000, 1_000], [undefined, 20_000, 2],
  ] as const) {
    const plan = rehearsalPlan(size, size === undefined);
    const f = plan.fixture;
    assert.equal(f.messages, messages);
    assert.equal(f.publicChannelsPerOrganization, channels);
    assert.equal(f.organizations, 10);
    assert.equal(f.membersPerOrganization, 1_000);
    assert.equal(f.topicsPerChannel, 100);
    const batches = seedBatches(f);
    assert.ok(batches.every(({ first, last }) => last - first + 1 <= 10));
    const keys = batches.flatMap(({ org, first, last }) =>
      Array.from({ length: last - first + 1 }, (_, i) => `${org}:${first + i}`));
    assert.equal(new Set(keys).size, channels * f.organizations);
    assert.equal(keys.length * f.messagesPerChannel, messages);
    assert.deepEqual(batches.at(-1), { org: 10, first: Math.max(1, channels - 9), last: channels });
  }
  for (const size of [undefined, '20k', 'constructor', '1M']) assert.throws(() => rehearsalPlan(size, false), /--size/);
  assert.throws(() => rehearsalPlan('50m', true), /--smoke/);
});

test('seed batches rebuild Create rows and the timing window includes commit', () => {
  const plan = rehearsalPlan(undefined, true);
  const seed = seedScript(plan);
  assert.equal(seed.match(/INSERT INTO channel_log/g)?.length, 10);
  assert.equal(seed.match(/WHERE organization_id = :'org'::uuid AND channel_id IN/g)?.length, 10);
  assert.equal(seed.match(/seed-scaled\.sql/g)?.length, 10);
  assert.match(seed, /seed-scaled-dimensions\.sql[\s\S]+seed-scaled\.sql/);
  assert.match(timedSql(transaction('LOCK TABLE messages;'), plan.stepTimeoutMs),
    /statement_timeout = 600000;[\s\S]+start_lsn[\s\S]+BEGIN;\nLOCK TABLE messages;\nCOMMIT;[\s\S]+pg_wal_lsn_diff/);
});

test('summary includes measurements and failed consistency results without performance gates', () => {
  const report: Report = {
    label: reportLabel, plan: rehearsalPlan('50m', false), startedAt: '', concurrentSends: false,
    lockTiming: 'included in total', sources: {}, environment: {}, steps: [
      { name: 'F2 rollback', timing: { seconds: 123.4567, walBytes: 32, databaseBytes: 100 } },
      { name: 'message_counts_check (rollback)', timing: { seconds: 10, walBytes: 0, databaseBytes: 100 },
        check: { organizations: 10, mismatches: 1 } },
    ],
    failure: { step: 'message_counts_check (rollback)', detail: '1 mismatch' },
  };
  const markdown = rehearsalMarkdown(report);
  assert.match(markdown, /^REHEARSAL \/ NOT EVIDENCE\n/);
  assert.match(markdown, /No concurrent sends/);
  assert.match(markdown, /\| F2 rollback \| 123\.457 \| 32 \| 100 \|/);
  assert.match(markdown, /1 discrepancies \/ 10 Organizations/);
  assert.match(markdown, /Run stopped during message_counts_check \(rollback\)/);
});

test('sample reports both counter layout and read parity', () => {
  const sample = {
    nilCounterRows: 0, storedMain: 299, mainOrdinal: 299, mainOwnOrdinal: 3,
    storedTopic: 7, topicOrdinal: 7, topicOwnOrdinal: 0,
    liveMain: 299, liveOwnMain: 3, liveTopic: 7, liveOwnTopic: 0,
  };
  assert.equal(sanityResult(sample), 'matched');
  assert.equal(sanityResult({ ...sample, nilCounterRows: 1 }), 'discrepancy');
  assert.equal(sanityResult({ ...sample, topicOrdinal: 0 }), 'discrepancy');
});
