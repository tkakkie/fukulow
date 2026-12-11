import assert from 'node:assert/strict';
import test from 'node:test';
import { extraReaderMentions, mentionIssues, pageIssues, type PageRow } from './c-read-oracle.ts';
import { readSample, requireReadSeries } from './c-read-validity.ts';

const row = (seq: number, topic: string | null = 'topic'): PageRow => ({
  visible: true, as_of_seq: 54, topic_id: topic, last_seq: seq, seq, id: 'message', mention_unread_count: 2,
});
const rows = Array.from({ length: 54 }, (_, i) => row(i + 1, i === 53 ? null : 'topic'));

test('the fixed-W oracle enforces exact order and limit, both exclusive cursor directions and a positive main row', () => {
  const desc = [...rows].reverse().slice(0, 51);
  assert.deepEqual(pageIssues(rows, desc, 54, 55, 51, false, true), []);
  assert.deepEqual(pageIssues(rows, rows.slice(0, 51), 54, 0, 51, true, false), []);
  assert.match(pageIssues(rows, rows.slice(0, 51), 54, 0, 51, true, true).join(' '), /no main-timeline/);
  for (const bad of [desc.slice(1), [...desc].reverse(), [row(55), ...desc.slice(1)], [...desc, row(3)], []]) {
    assert.match(pageIssues(rows, bad, 54, 55, 51, false, true).join(' '), /bounded page differs/);
  }
  assert.match(pageIssues(rows, desc, 54, 54, 51, false, false)[0], /cursor/);
  assert.match(pageIssues(rows, rows.slice(0, 51), 54, 1, 51, true, false)[0], /cursor/);
});

test('positive Mentions require nonzero counted Topic and main evidence for every selected reader', () => {
  const counts = [{ channel_id: 'target', mention_unread_count: 5, main_mention_unread_count: 1 }];
  assert.deepEqual(mentionIssues(counts, [row(1)], 'target'), []);
  assert.match(mentionIssues(counts, [row(1, null)], 'target')[0], /positive/);
  assert.match(mentionIssues([{ ...counts[0], main_mention_unread_count: 0 }], [row(1)], 'target')[0], /positive/);
  assert.match(mentionIssues(counts, [row(1)], 'different')[0], /positive/);
  assert.equal(extraReaderMentions([1]), '');
  assert.match(extraReaderMentions([1, 2, 1001]), /member-2.*member-1001/);
  assert.match(extraReaderMentions([2]), /organization_id=.*body='new'.*m.sender<>r.id/);
});

test('sample markers reject missing, truncated, duplicated and reordered documents; cell order is exact', () => {
  const explain = JSON.stringify([{ 'Execution Time': 1, 'Planning Time': 0.01, Plan: { 'Node Type': 'Result',
    'Actual Loops': 1, 'Actual Rows': 1, 'Plan Rows': 1 } }]);
  assert.equal(readSample(explain + '\n{"sample":1}', 1, 'counts')[0]['Execution Time'], 1);
  for (const raw of [explain, '[', explain + '\n{"sample":2}', explain + '\n{"sample":1}\n{}', '{"sample":1}\n' + explain]) {
    assert.throws(() => readSample(raw, 1, 'counts'), /reordered sample|incomplete JSON/);
  }
  assert.throws(() => readSample(explain.replace('"Planning Time":0.01,', '') + '\n{"sample":1}', 1, 'counts'), /planning time/);
  const series = [{ cell: 'a', ms: [1, 2] }, { cell: 'b', ms: [1, 2] }];
  const check = (cells: typeof series) => requireReadSeries(['a', 'b'], cells, x => x.cell, x => x.ms, 2);
  check(series);
  assert.throws(() => check(series.slice(0, 1)), /missing or extra/);
  assert.throws(() => check([...series].reverse()), /reordered read cell/);
  assert.throws(() => check([{ ...series[0], ms: [1, NaN] }, series[1]]), /invalid bounded reads/);
  assert.throws(() => check([{ ...series[0], ms: Array(2) }, series[1]]), /invalid bounded reads/);
});
