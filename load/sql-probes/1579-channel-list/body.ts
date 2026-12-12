import { createHash } from 'node:crypto';

export type Variant = 'base' | 'W0' | 'W1';
export type FixtureList = { generation: string; channels: string[] };
export type BodyEvidence = { bytes: number; content: string };

export const filledDescription = '🦉'.repeat(250);
export const nullDescriptionBytes = Buffer.byteLength('"description":null,');

function object(value: unknown): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed Channel list object');
  return value as Record<string, unknown>;
}

export function sorted(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(sorted);
  const row = object(value);
  return Object.fromEntries(Object.keys(row).sort().map(key => [key, sorted(row[key])]));
}

export function checkBody(bytes: Buffer, fixture: FixtureList, variant: Variant): BodyEvidence {
  const body = object(JSON.parse(bytes.toString('utf8')));
  if (!Array.isArray(body.channels) || body.channels.length !== fixture.channels.length)
    throw new Error('Visible Channel count differs from the fixture');
  if (body.history_generation !== fixture.generation) throw new Error('List history_generation differs from the fixture');
  const seen = new Set<string>();
  const channels = body.channels.map((value: unknown) => {
    const row = object(value);
    const { description, ...fields } = row;
    const match = typeof row.name === 'string' ? /^load-(0|[1-9][0-9]*)$/.exec(row.name) : null;
    const id = match && fixture.channels[Number(match[1])];
    if (!id || seen.has(id) || row.id !== id || row.history_generation !== fixture.generation)
      throw new Error('Channel identity or history_generation differs from the fixture');
    seen.add(id);
    if (variant === 'base' && Object.hasOwn(row, 'description')) throw new Error('Base Channel has a description field');
    if (variant === 'W0' && description !== null) throw new Error('W0 Channel description is not null');
    if (variant === 'W1' && (typeof description !== 'string' || [...description].length !== 250 || /\p{Surrogate}/u.test(description)))
      throw new Error('W1 Channel description is not 250 Unicode scalars');
    // The fresh stacks deliberately generate different UUIDs for the same fixture entities.
    return { ...fields, id: row.name, history_generation: 'fixture' };
  });
  const content = createHash('sha256').update(JSON.stringify(sorted({ ...body, channels, history_generation: 'fixture' }))).digest('hex');
  return { bytes: bytes.length, content };
}

export function compareBody(base: BodyEvidence, candidate: BodyEvidence, variant: 'W0' | 'W1', count: number) {
  if (base.content !== candidate.content) return 'List content differs apart from description';
  if (variant === 'W0' && candidate.bytes !== base.bytes + nullDescriptionBytes * count)
    return 'W0 body must equal base + 19 bytes per Channel';
}
