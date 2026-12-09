import assert from 'node:assert/strict';
import type { Census } from './census.ts';
import { censusFixtureFacts, censusSql } from './census-sql.ts';
import { chosen } from './exactness.ts';
import { ownerSql, type Fixture } from './fixture.ts';
import { hash, r6CensusHash } from './joint-plan.ts';
import { withPsql } from './psql.ts';
import { stableVisibility } from './validity.ts';
import { buildPages, sourcePin } from './variants.ts';
import { planHashes } from './plan.ts';
import type { Visibility } from './stats.ts';

export function frozenCensus(bytes: Buffer, fixtureHash: string): Census {
  assert.equal(hash(bytes), r6CensusHash, 'Census differs from archived r6');
  const data = JSON.parse(bytes.toString()) as Census & {
    fixtureHash: string; sourcePin: string; planHashes: typeof planHashes;
  };
  assert.equal(data.fixtureHash, fixtureHash, 'Fixture definition differs from archived r6');
  assert.equal(data.sourcePin, sourcePin);
  assert.deepEqual(data.planHashes, planHashes);
  assert.deepEqual(data.empty, []);
  return data;
}

export async function verifyJointCensus(fixture: Fixture, data: Census, matchCounts: boolean) {
  assert.deepEqual(censusFixtureFacts(fixture), data.facts);
  const pages = buildPages();
  await withPsql(fixture, async query => {
    const db = censusSql(query, fixture);
    for (const c of data.queries) {
      const counts = await db.counts(c.grams, c.scope);
      const driver = await chosen(query, fixture, pages, c.scope, c.tokens, c.ranked, 'V1');
      assert.deepEqual(counts, c.counts, `Census gram counts drift: ${c.id}/${c.scope}`);
      assert.equal(driver, c.chosen[16384], `Census driver drift: ${c.id}/${c.scope}`);
      if (matchCounts) assert.equal((await db.matches(c.tokens, c.scope, false)).count, c.matches,
        `Census match count drift: ${c.id}/${c.scope}`);
    }
  });
}

export function searchAccess(fixture: Fixture) {
  return ownerSql(fixture, `SELECT pg_stat_clear_snapshot() AS cleared \\gset
    SELECT relid, heap_blks_read, heap_blks_hit, idx_blks_read, idx_blks_hit
    FROM pg_statio_user_tables
    WHERE relid IN ('public.messages'::regclass, 'public.message_search_terms'::regclass)
    ORDER BY relid;`);
}

const r6Visibility = {pages: 1855115, allVisible: 1797224, vacuum: 2, autovacuum: 0};
export const matchesR6Visibility = (actual: Visibility) => stableVisibility({...r6Visibility, statsReset: actual.statsReset}, actual);
