import { drivingCandidates, firstPosition, normalization, tokens } from '../../search-engines/d3r/path.ts';
import { validateW1Case, type W1Case } from '../wal/wal-w1.ts';
import type { Postgres } from './docker.ts';

export const query = '開発 API';
export const scopedChannels = 224;
type Scope = Pick<W1Case, 'organization' | 'channels'>;

export function makeW1Case({ organization, channels }: Scope, normalized: string): W1Case {
  const words = tokens(normalized);
  const test = validateW1Case({
    organization, channels,
    // Intentionally omit the second production candidate (開発) to reproduce #1303's single driving term.
    candidates: drivingCandidates(words).slice(0, 1), tokens: words,
    beforeAt: firstPosition[0], beforeId: firstPosition[1], pageSize: 20,
  });
  if (new Set(channels).size !== scopedChannels || channels.length !== scopedChannels)
    throw new Error(`Expected ${scopedChannels} distinct #1303 scoped Channels`);
  return test;
}

export async function readW1Case({ psql }: Postgres) {
  const scope: Scope = JSON.parse(await psql(`SELECT json_build_object(
      'organization', c.organization_id, 'channels', json_agg(c.id ORDER BY md5(c.id::text)))
    FROM public.repro_channels r JOIN public.channels c ON c.id = r.id
    WHERE r.in_scope GROUP BY c.organization_id;`));
  return makeW1Case(scope, await psql(normalization(query), { asApp: true }));
}
