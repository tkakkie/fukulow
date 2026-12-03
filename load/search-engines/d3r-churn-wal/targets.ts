import assert from 'node:assert/strict';
import { full } from '../d3r-churn/design.ts';
import type { Sql } from '../d3r/engine.ts';

type Candidate = {organization: string; message: string; interleave: string};
export type Target = Omit<Candidate, 'interleave'> & {kind: 'Edit' | 'Delete'};
export const phaseIds = ['E1', 'E2', 'D1', 'M1', 'M2'] as const;
export type PhaseId = typeof phaseIds[number];

const compare = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

function assign({organization, message}: Candidate, kind: Target['kind']): Target {
  return {kind, organization, message};
}

export function sliceTargets(picked: Candidate[], size: number): Record<PhaseId, Target[]> {
  assert.equal(picked.length, size * 4, 'Insufficient diagnostic targets');
  assert.equal(new Set(picked.map(row => `${row.organization}/${row.message}`)).size, picked.length, 'Repeated diagnostic target');
  const edits = Math.round(size * full.editPercent / (full.editPercent + full.deletePercent));
  const slice = (offset: number, editCount: number) => picked.slice(offset, offset + size)
    .map((row, index) => ({...assign(row, index < editCount ? 'Edit' : 'Delete'), draw: row.interleave}))
    .sort((a, b) => compare(a.draw, b.draw) || compare(a.organization, b.organization) || compare(a.message, b.message))
    .map(({kind, organization, message}) => ({kind, organization, message}));
  const e1 = slice(0, size);
  return {E1: e1, E2: e1, D1: slice(size, 0), M1: slice(size * 2, edits), M2: slice(size * 3, edits)};
}

const id = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

export async function planTargets(sql: Sql, size: number) {
  // planModel's target draw stays private to the frozen harness and uses a different slice size.
  const raw = await sql(`SELECT organization_id, id,
    md5(concat_ws('/', ${full.seed}, 'interleave', organization_id, id))
    FROM public.messages WHERE NOT deleted
    ORDER BY md5(concat_ws('/', ${full.seed}, 'target', organization_id, id)) COLLATE "C", organization_id, id
    LIMIT ${size * 4};`);
  const picked = raw.split('\n').filter(Boolean).map(line => {
    const [organization, message, interleave] = line.split('|');
    assert.ok(id.test(organization) && id.test(message) && /^[0-9a-f]{32}$/.test(interleave), 'Invalid diagnostic target');
    return {organization, message, interleave};
  });
  return sliceTargets(picked, size);
}
