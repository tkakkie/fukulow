import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import type { Session } from './database.ts';
import { begin, org } from './sql.ts';

const eagerPositions = `SELECT channel_id, member_id, topic_id, read_seq, read_ordinal, read_own_ordinal
FROM topic_read_positions WHERE organization_id=${org}`;

export async function snapshotTopicPositions(reader: Pick<Session, 'query'>, positions = eagerPositions, transaction = begin) {
  await reader.query(`${transaction.replace('BEGIN;', 'BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;')}
DECLARE unread_topic_positions NO SCROLL CURSOR FOR
SELECT json_build_array(channel_id, member_id, topic_id, read_seq::text, read_ordinal::text, read_own_ordinal::text)
FROM (${positions}) normalized ORDER BY channel_id, member_id, topic_id;`);
}

export async function captureTopicPositions(reader: Pick<Session, 'query'>, file: string) {
  // At the largest point, ten million Topic rows exceed the memory budget for
  // a JSON array. Keep the normalized rows on disk and compare their digests.
  const hash = createHash('sha256');
  let bytes = 0;
  async function* chunks() {
    for (;;) {
      const rows = await reader.query('FETCH FORWARD 50000 FROM unread_topic_positions;');
      if (!rows) break;
      const chunk = Buffer.from(rows + '\n');
      hash.update(chunk);
      bytes += chunk.length;
      yield chunk;
    }
  }
  await pipeline(chunks(), createGzip(), createWriteStream(file));
  await reader.query('COMMIT;');
  return { bytes, sha256: hash.digest('hex') };
}
