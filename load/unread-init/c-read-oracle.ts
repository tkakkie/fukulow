import { isDeepStrictEqual } from 'node:util';
import { memberId } from './c-fixture.ts';
import { org } from './sql.ts';

export function extraReaderMentions(indices: number[]) {
  const readers = indices.filter(index => index !== 1);
  if (!readers.length) return '';
  return `INSERT INTO message_mentions (organization_id,channel_id,message_id,member_id)
SELECT m.organization_id,m.channel_id,m.id,r.id FROM messages m
CROSS JOIN (VALUES ${readers.map(index => `(${memberId(index)})`).join(',')}) r(id)
WHERE m.organization_id=${org} AND m.body='new' AND m.sender<>r.id AND m.seq%2=0;`;
}

export interface PageRow {
  last_seq: number | null;
  as_of_seq: number;
  topic_id: string | null;
  id: string | null;
  seq: number;
  visible: boolean;
  mention_unread_count: number;
}

export function pageIssues(full: PageRow[], page: PageRow[], w: number, cursor: number | null, limit: number,
    newer: boolean, main: boolean) {
  const issues: string[] = [];
  const rows = (result: PageRow[]) => result.filter(row => row.last_seq !== null);
  const expected = rows(full).sort((a, b) => (newer ? 1 : -1) * (a.last_seq! - b.last_seq!)).slice(0, limit);
  if (!isDeepStrictEqual(rows(page), expected) || page.length > limit ||
      [full, page].some(result => result.length > 1 && result.some(row => row.last_seq === null)) ||
      [...full, ...page].some(row => row.visible !== true || row.as_of_seq !== w || row.last_seq !== null &&
        (!Number.isSafeInteger(row.last_seq) || row.last_seq > w || cursor !== null &&
          (newer ? row.last_seq <= cursor : row.last_seq >= cursor)))) {
    issues.push('bounded page differs from the full fixed-W projection or violates its cursor');
  }
  if (main && !page.some(row => row.topic_id === null && row.id && row.seq === row.last_seq)) {
    issues.push('bounded fixed-W page has no main-timeline Message');
  }
  return issues;
}

export function mentionIssues(counts: { channel_id: string; mention_unread_count: number; main_mention_unread_count: number }[],
    projection: PageRow[], channel: string) {
  const target = counts.find(row => row.channel_id === channel);
  return target && Number.isSafeInteger(target.mention_unread_count) && Number.isSafeInteger(target.main_mention_unread_count) &&
    target.mention_unread_count > target.main_mention_unread_count && target.main_mention_unread_count > 0 &&
    projection.some(row => row.topic_id && Number.isSafeInteger(row.mention_unread_count) && row.mention_unread_count > 0)
    ? [] : ['expected positive counted main and Topic Mentions for the reader'];
}
