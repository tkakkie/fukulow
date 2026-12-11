import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { cMatrix, frontier, pointId } from './c-fixture.ts';
import { extraReaderMentions, mentionIssues, pageIssues, type PageRow } from './c-read-oracle.ts';
import { readSample, requireReadSeries } from './c-read-validity.ts';
import { readCases } from './c-reads.ts';
import { postGrant } from './sql.ts';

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

test('matching short oracle and bounded results fail when the fixture must fill the page', () => {
  const short = rows.slice(-50);
  const page = [...short].reverse();
  assert.match(pageIssues(short, page, 54, 55, 51, false, true)[0], /bounded page differs/);
  assert.deepEqual(pageIssues(short, page, 54, 55, 51, false, true, false), []);
});

test('positive Mentions require nonzero counted Topic and main evidence for every selected reader', () => {
  const counts = [{ channel_id: 'target', mention_unread_count: 5, main_mention_unread_count: 1 }];
  assert.deepEqual(mentionIssues(counts, [row(1)], 'target'), []);
  assert.match(mentionIssues(counts, [row(1, null)], 'target')[0], /positive/);
  assert.match(mentionIssues([{ ...counts[0], main_mention_unread_count: 0 }], [row(1)], 'target')[0], /positive/);
  assert.match(mentionIssues(counts, [row(1)], 'different')[0], /positive/);
});

test('the read fixture adds a counted main Mention even when the even sequence is a self-mention', () => {
  // Run the fixture INSERTs with SQLite. Adapt PostgreSQL syntax and model
  // message_mention_scope on INSERT so the test needs no measurement host.
  const md5 = (value: string) => createHash('md5').update(value).digest('hex');
  for (const rehearsal of [true, false]) {
    const matrix = cMatrix(rehearsal);
    const points = [...matrix.filter(p => p.stratum !== 'original'), ...matrix.filter(p => p.operation === 'regrant')];
    for (const point of points) {
      using db = new DatabaseSync(':memory:');
      db.function('md5', value => md5(String(value)));
      db.function('split_part', (value, separator, field) => String(value).split(String(separator))[Number(field) - 1]);
      db.exec(`
CREATE TABLE channels (organization_id TEXT, id TEXT, name TEXT);
INSERT INTO channels VALUES (md5('org'),md5('channel-1'),'channel-1');
CREATE TABLE channel_message_sequences (organization_id TEXT, seq INTEGER);
CREATE TABLE topics (organization_id TEXT, id TEXT, last_seq INTEGER, message_count INTEGER);
CREATE TABLE messages (organization_id TEXT, id TEXT PRIMARY KEY, channel_id TEXT, seq INTEGER, sender TEXT,
  client_message_id TEXT, body TEXT, topic_id TEXT, created_at TEXT, deleted BOOLEAN DEFAULT false);
CREATE TABLE message_mentions (organization_id TEXT, channel_id TEXT, message_id TEXT, member_id TEXT,
  topic_id TEXT, counted BOOLEAN, PRIMARY KEY (organization_id,message_id,member_id));
CREATE TRIGGER message_mention_scope AFTER INSERT ON message_mentions BEGIN
  UPDATE message_mentions SET topic_id=m.topic_id, counted=(m.sender<>NEW.member_id AND NOT m.deleted)
  FROM messages m WHERE m.organization_id=NEW.organization_id AND m.id=NEW.message_id
    AND message_mentions.organization_id=NEW.organization_id AND message_mentions.message_id=NEW.message_id
    AND message_mentions.member_id=NEW.member_id;
END;
CREATE TABLE series (g INTEGER);
WITH RECURSIVE numbers(g) AS (VALUES (1) UNION ALL SELECT g+1 FROM numbers WHERE g<${point.topics + 2})
INSERT INTO series SELECT g FROM numbers;`);
      const fixtureSql = (sql: string) => sql.replaceAll('::uuid', '').replaceAll("timestamptz '", "'")
        .replace(`generate_series(1,${point.topics}+2)g`, 'series').replace('UPDATE topics t', 'UPDATE topics AS t');
      const counts = db.prepare(`SELECT count(*) FILTER (WHERE x.counted) AS counted,
  count(*) FILTER (WHERE x.counted AND x.topic_id IS NULL) AS main,
  count(*) FILTER (WHERE x.topic_id IS NULL AND m.sender=x.member_id) AS self
FROM message_mentions x JOIN messages m ON m.organization_id=x.organization_id AND m.id=x.message_id
WHERE x.member_id=? AND m.seq>?`);
      const label = pointId(point);
      const initial = frontier(point);
      db.exec(fixtureSql(postGrant(point.topics, initial, false, true)));
      const base = counts.get(md5('member-1'), initial)!;
      if (point.stratum === 'at-cutoff') assert.equal(base.main, 1, label);
      if (point.stratum === 'over-cutoff') {
        assert.equal(base.main, 0, label);
        assert.equal(base.self, 1, label);
      }
      const readers = [...new Set(readCases(point).map(c => c.memberIndex))];
      db.exec(fixtureSql(extraReaderMentions(readers)));
      for (const index of readers) {
        const result = counts.get(md5(`member-${index}`), initial)!;
        assert.equal(result.main, 1, `${label} member-${index}`);
        assert.ok(Number(result.counted) > Number(result.main), `${label} member-${index} Topic Mentions`);
      }
    }
  }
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
