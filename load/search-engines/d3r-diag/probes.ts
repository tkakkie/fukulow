import { execute, prepare } from './arguments.ts';
import type { CensusQuery } from './census.ts';
import type { Fixture } from './fixture.ts';
import { appQuery, type Query } from './psql.ts';
import { probeListSql, type Pages } from './variants.ts';

export const probeProfileVariants = ['V1', 'Vf'] as const;
type ProbeProfileVariant = typeof probeProfileVariants[number];

export function probeProfileSql(pages: Pages, variant: ProbeProfileVariant) {
  return probeListSql(pages[variant]) + `,
scoped_driving AS (
  SELECT t.channel_id, t.created_at, t.message_id
  FROM public.message_search_terms t
  WHERE t.organization_id=$1 AND t.channel_id=ANY($2)
    AND t.term=(SELECT term FROM driving) COLLATE pg_catalog."C"
    AND (t.created_at,t.message_id)<($5::text::timestamptz,$6)
), first_rejections AS (
  SELECT missed.rank, count(*) AS first_rejections
  FROM scoped_driving t
  LEFT JOIN LATERAL (
    SELECT probe.rank FROM other_terms, unnest(terms) WITH ORDINALITY AS probe(term, rank)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.message_search_terms o WHERE o.organization_id=$1 AND o.channel_id=t.channel_id
        AND o.term=probe.term COLLATE pg_catalog."C" AND o.created_at=t.created_at AND o.message_id=t.message_id
    )
    ORDER BY probe.rank LIMIT 1
  ) missed ON true
  GROUP BY missed.rank
)
SELECT json_build_object('terms', (SELECT coalesce(json_agg(json_build_object('term', p.term, 'rank', p.rank,
    'rejected', coalesce(f.first_rejections,0)) ORDER BY p.rank), '[]')
    FROM other_terms, unnest(terms) WITH ORDINALITY p(term,rank) LEFT JOIN first_rejections f USING(rank)),
  'passed', coalesce((SELECT first_rejections FROM first_rejections WHERE rank IS NULL),0));`;
}

export async function probeProfile(query: Query, fixture: Fixture, pages: Pages, datum: CensusQuery, variant: ProbeProfileVariant) {
  const output = await appQuery(query, fixture, `${prepare(probeProfileSql(pages, variant), variant)}
${execute(fixture, datum.scope, datum.tokens, datum.ranked, variant, datum.chosen[16384])};
DEALLOCATE diag_page;`);
  return JSON.parse(output) as {terms: {term: string; rank: number; rejected: number}[]; passed: number};
}
