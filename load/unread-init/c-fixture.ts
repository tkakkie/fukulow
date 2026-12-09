import { matrix, type Point } from './model.ts';
import { channels, fullMembers, fullTopics } from './paired-rules.ts';
import { channel, fixture, org } from './sql.ts';

export type Stratum = 'original' | 'at-cutoff' | 'over-cutoff' | 'mixed' | 'near-all-marked';
export interface CPoint extends Point {
  stratum: Stratum;
  lifecycle: boolean;
}

export const pointId = (p: CPoint) => `${p.operation}-${p.topics}x${p.members}-${p.stratum}`;
export const memberId = (index: number) => `md5('member-${index}')::uuid`;
export const historicalPairs = (p: CPoint) => ['at-cutoff', 'over-cutoff', 'mixed'].includes(p.stratum)
  ? Math.floor(p.topics * p.members * 5 / 100) + Number(p.stratum === 'over-cutoff') : 0;
export const frontier = (p: CPoint) => p.topics + historicalPairs(p) + Number(p.operation === 'regrant');
export const useSnapshot = (p: CPoint, enabled: boolean) => enabled && p.operation === 'public'
  && p.members >= 100 && historicalPairs(p) <= Math.floor(p.topics * p.members * 5 / 100);
export const authorIndex = (p: CPoint) => p.stratum === 'mixed' ? 2 : 1;

// Start the extra authors' history at Member 1 (2 in mixed), with one Message
// for each distinct authored Topic×admitted Member pair. The owner remains legacy.
export function cFixture(p: CPoint) {
  const history = historicalPairs(p);
  const legacy = p.stratum === 'mixed' ? `
INSERT INTO channel_members (organization_id,channel_id,member_id,membership_revision)
VALUES (${org},${channel},${memberId(p.members + 1)},0);
` : '';
  const sql = fixture(p.stratum === 'mixed' ? { ...p, members: p.members + 1 } : p, channels);
  if (!history) return sql;
  const author = p.stratum === 'mixed' ? '2' : '1';
  // Rotate the authors by Topic so sparse history can include both hits and misses.
  return sql + legacy + `
INSERT INTO messages (organization_id,id,channel_id,seq,sender,client_message_id,body,topic_id,created_at)
SELECT ${org},md5('history-'||i)::uuid,${channel},${p.topics}+i,
    md5('member-'|| (1+((i-1)/${p.topics}+(i-1)%${p.topics}+${author}-1)%${p.members}))::uuid,
    md5('history-'||i)::uuid,'history',md5('topic-1-'||(1+(i-1)%${p.topics}))::uuid,timestamptz '2026-11-01'
FROM generate_series(1,${history}) i;
UPDATE topics t SET last_seq=h.last_seq, message_count=t.message_count+h.n
FROM (SELECT topic_id,max(seq) last_seq,count(*) n FROM messages
      WHERE organization_id=${org} AND channel_id=${channel} AND body='history' GROUP BY topic_id) h
WHERE t.organization_id=${org} AND t.channel_id=${channel} AND t.id=h.topic_id;
UPDATE channel_message_sequences SET seq=${frontier(p)} WHERE organization_id=${org} AND channel_id=${channel};
ANALYZE;
`;
}

export function cMatrix(rehearsal: boolean, tiny = false): CPoint[] {
  const originals = matrix(rehearsal ? [10] : fullTopics, rehearsal ? [1] : fullMembers)
    .map(p => ({ ...p, stratum: 'original' as const,
      lifecycle: p.operation === 'public' && p.topics === 10000 && p.members === 1000 }));
  const extras: CPoint[] = (['at-cutoff', 'over-cutoff', 'mixed', 'near-all-marked'] as const)
    .map(stratum => ({ operation: 'public', stratum, topics: rehearsal ? 10 : 10000,
      members: rehearsal ? 100 : 1000, lifecycle: stratum === 'at-cutoff' }));
  if (rehearsal) {
    const zero: CPoint = { operation: 'public', stratum: 'original', topics: 10, members: 100, lifecycle: true };
    return tiny ? [zero, extras[0], extras[1], extras[2], extras[3]] : [...originals, zero, ...extras];
  }
  return [...originals, ...extras];
}

export function assertRoute(point: CPoint, enabled: boolean, evidence: Route) {
  const shared = useSnapshot(point, enabled);
  const admitted = point.operation === 'public' ? point.members : 0;
  const expected = {
    pointers: shared ? admitted : 0, headers: Number(shared), totals: shared ? point.topics : 0,
    own: shared ? historicalPairs(point) : 0, admitted,
    explicit: admitted * (shared ? 0 : point.topics), density: historicalPairs(point),
  };
  for (const key of Object.keys(expected) as (keyof Route)[]) {
    if (evidence[key] !== expected[key]) throw new Error(`unexpected route ${pointId(point)} enabled=${enabled}: ${key}=${evidence[key]} expected ${expected[key]}`);
  }
}

export interface Route {
  pointers: number; headers: number; totals: number; own: number;
  admitted: number; explicit: number; density: number;
}

export const routeSql = (point: CPoint) => `
WITH admitted AS (
    SELECT ${org} AS organization_id, ${channel} AS channel_id, md5('member-'||i)::uuid AS member_id
    FROM generate_series(1,${point.operation === 'public' ? point.members : 0}) i
)
SELECT json_build_object(
  'pointers',(SELECT count(*) FROM channel_read_positions r JOIN admitted USING (organization_id,channel_id,member_id)
              WHERE snapshot_id IS NOT NULL AND initial_seq=${frontier(point)}),
  'headers',(SELECT count(*) FROM unread_snapshots WHERE organization_id=${org} AND channel_id=${channel}),
  'totals',(SELECT count(*) FROM unread_snapshot_totals WHERE organization_id=${org} AND channel_id=${channel}),
  'own',(SELECT count(*) FROM unread_snapshot_own WHERE organization_id=${org} AND channel_id=${channel}),
  'admitted',(SELECT count(*) FROM channel_read_positions r JOIN admitted USING (organization_id,channel_id,member_id)
              WHERE initial_seq=${frontier(point)}),
  'explicit',(SELECT count(*) FROM topic_read_positions r JOIN admitted USING (organization_id,channel_id,member_id)),
  'density',(SELECT count(*) FROM message_append_counts k JOIN admitted USING (organization_id,channel_id,member_id)
             JOIN topics t ON (t.organization_id,t.channel_id,t.id)=(k.organization_id,k.channel_id,k.scope_id)
             WHERE k.appended>0));
`;
