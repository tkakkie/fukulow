import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BlockEvidence, Create, Read } from './evidence.ts';
import { plan, slots } from './plan.ts';
import { verdict } from './verdict.ts';

const makeRead = (channel?: string, index = 1): Read => ({
  id: String(index), at: 2000, end: 2001, status: 200,
  ...(channel ? { channel, after: 0, last: 50, hasMore: false, floor: 50, events: 50 } : { gated: 1 }),
});
const create: Create = { org: 'O', channel: 'C', id: 'message', seq: 52, sender: 'B', eligible: ['A'], burst: 0 };
const notice = { at: 2050, tag: '["O","C",52]', data: { organizationId: 'O', channelId: 'C', messageId: 'message' } };
const measurement = (block: ReturnType<typeof plan>[number]): BlockEvidence => {
  const planned = slots(block).length;
  return { block, start: 1000, planned, onSchedule: planned, sendMs: Array(planned).fill(100), creates: [],
    crashes: 0, gates: { cooldown: true, pinning: true, hostBusy: true }, problems: [],
    pages: ['A', 'B'].map(id => ({ id, channels: ['C', 'D', 'E'], reads: [], widths: [], notices: [], batches: [] })),
    server: { cpuSeconds: 1, durationMs: block.durationMs, access: [], statements: [] } };
};
const data = () => plan('smoke').map(measurement);
const judge = (blocks: BlockEvidence[]) => verdict('smoke', blocks);
const observedReads = [{ id: '1', page: 0, channel: 'C', status: 200, ms: 1 }, { id: '2', page: 0, status: 200, ms: 1 }];

test('accepts complete AB coverage and an eligible Create with one legitimate dispatch', () => {
  const rows = data();
  rows[1].creates.push(create);
  rows[1].pages[0].notices.push(notice);
  rows[1].server.access.push(...observedReads);
  assert.equal(judge(rows).status, 'PASS');
});

test('an eligible ON cell fails criterion 3 or 6 when its corresponding route has no reads', () => {
  for (const [index, criterion] of ([3, 6] as const).entries()) {
    const rows = data();
    rows[1].creates.push(create);
    rows[1].pages[0].notices.push(notice);
    rows[1].server.access.push(observedReads[1 - index]);
    const outcome = judge(rows);
    assert.equal(outcome.status, 'FAIL');
    assert.equal(outcome.cells[0].checks[criterion], false);
  }
});

test('criterion 1 rejects two in-flight or queued requests independently', () => {
  for (const width of [{ inFlight: 2, queued: 1 }, { inFlight: 1, queued: 2 }]) {
    const rows = data();
    rows[1].pages[0].widths.push({ channel: 'C', ...width });
    assert.equal(judge(rows).cells[0].checks[1], false);
  }
});

test('criterion 2 uses each page and each burst with an exact ceiling', () => {
  const rows = data();
  rows[3].creates.push(create);
  rows[3].pages[0].notices.push(notice);
  rows[3].pages[0].reads.push(makeRead('C', 1), makeRead('C', 2));
  assert.equal(judge(rows).cells[1].checks[2], true);
  rows[3].pages[0].reads.push(makeRead('C', 3));
  assert.equal(judge(rows).cells[1].checks[2], false);
});

test('criterion 3 rejects independently slow p95, p99, event latency, 5xx and 429', () => {
  const mutate: ((row: BlockEvidence) => void)[] = [
    row => { row.sendMs.fill(105.01); },
    row => { row.sendMs.fill(110.01, -3); },
    ...[ [200, 250.01], [503, 4], [429, 4] ].map(([status, ms]) => (row: BlockEvidence) => {
      row.server.access.push({ id: '1', page: 0, channel: 'C', status, ms });
    }),
  ];
  for (const change of mutate) {
    const rows = data();
    change(rows[1]);
    assert.equal(judge(rows).cells[0].checks[3], false);
  }
});

test('criterion 4 rejects duplicate, own, non-eligible, OFF and mismatched-id notifications', () => {
  for (const variant of ['duplicate', 'own', 'other', 'off', 'mismatched']) {
    const rows = data();
    const row = rows[variant === 'off' ? 0 : 1];
    row.creates.push(variant === 'own' ? { ...create, sender: 'A' } : create);
    const page = row.pages[variant === 'other' ? 1 : 0];
    page.notices.push(variant === 'mismatched' ? { ...notice, data: { ...notice.data, messageId: 'different' } } : notice);
    if (variant === 'duplicate') page.notices.push(notice);
    assert.equal(judge(rows).cells[0].checks[4], false, variant);
  }
});

test('criterion 5 marks each invalidity INVALID and accepts exactly 99 percent', () => {
  const mutate: ((row: BlockEvidence) => void)[] = [
    row => { row.onSchedule = Math.ceil(row.planned * .99) - 1; },
    row => { row.crashes = 1; },
    ...(['cooldown', 'pinning', 'hostBusy'] as const).map(gate => (row: BlockEvidence) => { row.gates[gate] = false; }),
  ];
  for (const change of mutate) {
    const rows = data();
    change(rows[3]);
    const result = judge(rows);
    assert.equal(result.status, 'INVALID');
    assert.deepEqual(result.cells, []);
  }
  const rows = data();
  rows[3].onSchedule = 198;
  assert.equal(judge(rows).status, 'PASS');
  rows.pop();
  const result = judge(rows);
  assert.equal(result.status, 'INVALID');
  assert.deepEqual(result.cells, []);
});

test('criterion 6 rejects each client aggregation and server load violation', () => {
  const mutate: ((row: BlockEvidence) => void)[] = [
    row => { row.pages[0].widths.push({ inFlight: 2, queued: 1 }); },
    row => { row.pages[0].widths.push({ inFlight: 1, queued: 2 }); },
    row => {
      for (let i = 0; i < 3; i++) {
        const read = makeRead(undefined, i);
        row.pages[0].reads.push(read);
        row.pages[0].batches.push({ id: read.id, candidates: 1, dispatched: 1 });
      }
    },
    row => { row.pages[0].reads.push(makeRead(undefined, 1), makeRead(undefined, 2)); },
    row => { row.server.cpuSeconds = 1.1001; },
    ...[[200, 100.01], [500, 5], [429, 5]].map(([status, ms]) => (row: BlockEvidence) => {
      row.server.access.push({ id: '1', page: 0, status, ms });
    }),
  ];
  for (const change of mutate) {
    const rows = data();
    change(rows[3]);
    assert.equal(judge(rows).cells[1].checks[6], false);
  }
});

test('omissions fail the verdict even when criteria 4 and 7 permit a capped tail', () => {
  for (const index of [1, 3, 5]) {
    const rows = data();
    rows[index].creates.push(create);
    rows[index].server.access.push(...observedReads);
    rows[index].pages[0].reads.push({ ...makeRead('C'), hasMore: true, floor: 52, skipped: { last: 50, floor: 52 } });
    const outcome = judge(rows);
    assert.equal(outcome.status, 'FAIL');
    const cell = outcome.cells[(index - 1) / 2];
    assert.equal(cell.checks[4], true);
    assert.equal(cell.checks[7], true);
    assert.equal(cell.omissions, 1);
    assert.equal(cell.expectedZeroOmissions, true);
    assert.equal(cell.zeroOmissions, false);
  }
});

test('criterion 7 fails criterion 4 for uncovered loss, an unauthorized skip, or another page/Channel’s skip', () => {
  for (const variant of ['none', 'without has_more', 'wrong page', 'wrong channel', 'exclusive lower end', 'above floor']) {
    const rows = data();
    const row = rows[3];
    row.creates.push({ ...create, seq: variant === 'exclusive lower end' ? 50 : variant === 'above floor' ? 53 : 52 });
    if (variant !== 'none') row.pages[variant === 'wrong page' ? 1 : 0].reads.push({
      ...makeRead(variant === 'wrong channel' ? 'D' : 'C'),
      hasMore: variant !== 'without has_more', floor: 52, skipped: { last: 50, floor: 52 },
    });
    const result = judge(rows).cells[1];
    assert.equal(result.checks[4], false, variant);
    assert.equal(result.checks[7], false, variant);
    assert.equal(result.omissions, 1, variant);
    assert.equal(result.zeroOmissions, false, variant);
  }
});
