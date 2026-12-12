import { createHash } from 'node:crypto';
import type { SectionLayout } from '../../../web/src/api-schema.d.ts';
import { sorted } from '../1579-channel-list/body.ts';
import { uuid, type Variant } from './fixture.ts';

export const emptyMutes = ',"muted_channel_ids":[]';
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const sameSet = (actual: unknown, expected: readonly string[]) => Array.isArray(actual) &&
  actual.length === expected.length && new Set(actual).size === expected.length && expected.every(id => actual.includes(id));

export function checkLayout(body: Buffer, channels: readonly string[], variant: Variant) {
  const raw = body.toString('utf8');
  const layout: SectionLayout & { muted_channel_ids?: unknown } = JSON.parse(raw);
  if (typeof layout.generation !== 'string' || !/^(0|[1-9][0-9]*)$/.test(layout.generation) ||
    !Array.isArray(layout.sections) || !Array.isArray(layout.other_channel_ids) ||
    layout.sections.some(section => !uuid.test(section.id) || typeof section.name !== 'string' || !Array.isArray(section.channel_ids)))
    throw new Error('Malformed SectionLayout');
  const visible = [...layout.sections.flatMap(section => section.channel_ids), ...layout.other_channel_ids];
  if (!sameSet(visible, channels)) throw new Error('Fixture-shape mismatch in accessible ordinary Channels');
  const { muted_channel_ids, ...unmuted } = layout;
  if (variant === 'base' ? Object.hasOwn(layout, 'muted_channel_ids') :
    !sameSet(muted_channel_ids, variant === 'W0' ? [] : channels))
    throw new Error(variant + ' muted_channel_ids differs from expected set');
  const extended = variant === 'base' && body[body.length - 1] === 125
    ? digest(Buffer.concat([body.subarray(0, -1), Buffer.from(emptyMutes + '}')]))
    : null;
  return {
    bytes: body.length, raw: digest(body), extended,
    content: digest(Buffer.from(JSON.stringify(sorted(unmuted)))), sections: layout.sections.length,
  };
}
export type LayoutEvidence = ReturnType<typeof checkLayout>;

export function compareLayout(base: LayoutEvidence, candidate: LayoutEvidence, variant: 'W0' | 'W1') {
  if (base.content !== candidate.content) return 'layout content differs from base';
  if (variant === 'W0' && (candidate.bytes !== base.bytes + Buffer.byteLength(emptyMutes) || candidate.raw !== base.extended))
    return 'body differs from base + 23 bytes for muted_channel_ids';
}
