import assert from 'node:assert/strict';
import { tokens } from '../d3r/path.ts';
import { caps, classify, countFor, grams, winner, type Candidate, type Counts } from './census-rules.ts';
import { censusSql } from './census-sql.ts';
import { type Fixture } from './fixture.ts';
import { margin, scopes, type QueryId, type Scope } from './plan.ts';
import { withPsql } from './psql.ts';

export type CensusQuery = Candidate & {id: QueryId; scope: Scope; counts: Counts;
  chosen: Record<number, string>; saturated: number; matches: number};
export type Census = {sampleSize: number; facts: {messages: number; channels: number};
  empty: QueryId[]; mQualified: number; queries: CensusQuery[]};

export async function census(fixture: Fixture): Promise<Census> {
  return (await withPsql(fixture, async query => {
    const db = censusSql(query, fixture);
    const facts = await db.fixtureFacts();
    assert.deepEqual(facts, {messages: 580091, channels: 224}, 'Unexpected W1 fixture dimensions');
    const bodies = await db.sample();
    assert.equal(bodies.length, 5000);
    const counts: Counts = Object.create(null);
    const sampleGrams = grams(bodies.flatMap(tokens));
    for (let start = 0; start < sampleGrams.length; start += 512) {
      Object.assign(counts, await db.counts(sampleGrams.slice(start, start + 512), 224));
    }
    const matched = new Map<string, number>();
    const matches = async (words: string[]) => {
      const key = JSON.stringify(words);
      if (!matched.has(key)) matched.set(key, (await db.matches(words, 224, false)).count);
      return matched.get(key)!;
    };
    const {found, empty} = await classify({bodies, counts, matches, countNew: terms => db.counts(terms, 224),
      normalize: db.normalize});
    const queries: CensusQuery[] = [];
    for (const scope of scopes) {
      const scopeCounts = scope === 224 ? counts : await db.counts(grams([...found.values()].flatMap(c => c.tokens)), scope);
      for (const [id, candidate] of found) {
        const counts = Object.fromEntries(candidate.grams.map(term => [term, countFor(scopeCounts, term)]));
        queries.push({...candidate, id, scope, counts,
          chosen: Object.fromEntries(caps.map(cap => [cap, winner(candidate.ranked, counts, cap)])),
          saturated: candidate.ranked.filter(term => countFor(counts, term) >= caps[0]).length,
          matches: scope === 224 ? await matches(candidate.tokens) : (await db.matches(candidate.tokens, scope, false)).count});
      }
    }
    const mQualified = margin.filter(id => id === 'T1' || id === 'L1' || id.startsWith('M-')).filter(id => found.has(id)).length;
    return {sampleSize: bodies.length, facts, empty, mQualified, queries};
  })).result;
}

export const queryAt = (data: Census, id: QueryId, scope: Scope) => {
  const query = data.queries.find(q => q.id === id && q.scope === scope);
  assert.ok(query, `Missing census query: ${id} at ${scope} Channels`);
  return query;
};
