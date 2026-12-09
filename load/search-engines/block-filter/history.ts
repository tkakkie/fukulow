import assert from 'node:assert/strict';
import type { Fixture } from '../../diag-621/wal/wal-fixture.ts';

export async function growHistory(fixture: Fixture, messages: number, checkActive: () => void) {
  const stride = Number(await fixture.psql('SELECT max(seq) FROM public.messages;'));
  assert.ok(stride > 0 && Number.isSafeInteger(stride * 10));
  const olderThrough = 9 * stride;
  await fixture.psql('TRUNCATE public.message_search_terms, block_filter.blocks, block_filter.coverage;', 'CHECKPOINT;');
  // W1 has timestamp regressions. Rank its rows only after all 1x sampling ends.
  await fixture.psql(`SET session_replication_role = replica;
    WITH ranked AS (
      SELECT organization_id, id, ${olderThrough} + row_number()
        OVER (PARTITION BY organization_id, channel_id ORDER BY created_at, id) AS seq
      FROM public.messages
    )
    UPDATE public.messages m SET seq = r.seq, version = m.version - m.seq + r.seq
    FROM ranked r WHERE m.organization_id = r.organization_id AND m.id = r.id;`);
  for (let copy = 1; copy <= 9; copy++) {
    checkActive();
    const offset = stride * copy;
    await fixture.psql(`SET session_replication_role = replica;
      INSERT INTO public.messages
        (organization_id, id, channel_id, seq, sender, client_message_id, body, created_at, version, send_digest, deleted)
      SELECT organization_id, md5('block-copy/${copy}/' || id)::uuid, channel_id,
        seq - ${offset}, sender, md5('block-client/${copy}/' || id)::uuid,
        body || ' ' || chr(57344 + get_byte(tag, 0)) || chr(57600 + get_byte(tag, 1)),
        created_at - interval '120 days' * ${copy}, version - ${offset}, send_digest, deleted
      FROM public.messages CROSS JOIN LATERAL (SELECT sha256(('${copy}/' || id)::bytea) AS tag) s
      WHERE seq > ${olderThrough};`);
  }
  const counts = JSON.parse(await fixture.psql(`SELECT json_build_array(count(*),
    count(*) FILTER (WHERE seq > ${olderThrough})) FROM public.messages;`));
  assert.deepEqual(counts, [messages * 10, messages]);
  await fixture.psql('VACUUM (ANALYZE) public.messages;');
  return olderThrough;
}

export async function verifyGrownHistory(fixture: Fixture, olderThrough: number) {
  const report = JSON.parse(await fixture.psql(`WITH ordered AS (
    SELECT organization_id, channel_id, seq, created_at,
      lag(created_at) OVER (PARTITION BY organization_id, channel_id ORDER BY seq) AS previous_at
    FROM public.messages
  )
  SELECT json_build_object(
    'timestampRegressions', count(*) FILTER (WHERE created_at < previous_at),
    'olderTailMessages', count(*) FILTER (WHERE seq <= ${olderThrough} AND seq > coalesce(c.hi_seq, 0)),
    'w1TailMessages', count(*) FILTER (WHERE seq > ${olderThrough} AND seq > coalesce(c.hi_seq, 0)))
  FROM ordered LEFT JOIN block_filter.coverage c USING (organization_id, channel_id);`));
  assert.equal(report.timestampRegressions, 0, '10x timestamps must be nondecreasing by seq in every Channel');
  assert.equal(report.olderTailMessages, 0, '10x unsealed tails must contain only W1 Messages');
  assert.ok(report.w1TailMessages > 0, 'Expected W1 Messages in 10x unsealed tails');
  return report;
}
