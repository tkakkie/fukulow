import { createHash } from 'node:crypto';
import { config, type Arm, type Surface } from './config.ts';
import { cursorDepth } from './cursors.ts';

type Kind = 'create' | 'reaction';
export type MixedPosition = Readonly<{ seq: number; kind: Kind }>;
export type MixedChannel = Readonly<{ name: string; id: string; tail: number }>;
export type MixedPage = Readonly<{
  channel: MixedChannel; surface: Surface; limit: number; depth: number; afterSeq: number;
}>;
const seed = config.replay.fixture.reactionOverlay.seed;
const length = config.replay.cells.b.overlayPositions;
const surfaces = Object.keys(config.replay.surfaces) as Surface[];

export function mixedOverlay(arm: Arm, name: string): readonly Kind[] {
  if (!config.replay.cursorSchedule.expanded.channels.some(channel => channel === name)) throw new Error('Unknown replay Channel case');
  // Alternation balances every even-length window, including overlapping pages with different cursors.
  const parity = createHash('sha256').update(JSON.stringify([seed, name])).digest()[0] % 2;
  return Array.from({ length }, (_, index) => arm === 'A' && index % 2 === parity ? 'reaction' : 'create');
}

export function mixedPages(channels: readonly MixedChannel[]): MixedPage[] {
  const expected = config.replay.cursorSchedule.expanded.channels;
  if (channels.length !== expected.length || new Set(channels.map(channel => channel.id)).size !== expected.length) {
    throw new Error('Cell b requires every distinct Channel case');
  }
  return expected.flatMap(name => {
    const matching = channels.filter(channel => channel.name === name);
    const [channel] = matching;
    if (matching.length !== 1 || !channel.id || !Number.isSafeInteger(channel.tail) || channel.tail < length) {
      throw new Error(`Missing or invalid Cell b Channel: ${name}`);
    }
    return surfaces.flatMap(surface => {
      const limit = config.replay.surfaces[surface].limit;
      const depths = new Set(Array.from({ length: config.replay.timedRequestsPerBlock }, (_, iteration) =>
        cursorDepth('b', surface, channel.tail, 'recent', 0, iteration)));
      return Array.from(depths, depth => {
        const count = surface === 'websocket' ? depth : Math.min(depth, limit);
        if (!Number.isSafeInteger(depth) || depth > length || count <= 0 || count % 2 !== 0) {
          throw new Error(`Cell b page cannot be balanced at ${name}/${surface}/${depth}`);
        }
        return { channel, surface, limit, depth, afterSeq: channel.tail - depth };
      });
    });
  });
}

// Read untimed from the settled fixture through the runner's actual scheduled surface.
export async function verifyMixedPages(
  arm: Arm, channels: readonly MixedChannel[], read: (page: MixedPage) => Promise<readonly MixedPosition[]>,
) {
  const hash = createHash('sha256').update(JSON.stringify({ seed, arm }));
  const evidence = [];
  for (const page of mixedPages(channels)) {
    const { channel, surface, depth, limit, afterSeq } = page;
    const count = surface === 'websocket' ? depth : Math.min(depth, limit);
    const kinds = mixedOverlay(arm, channel.name).slice(length - depth, length - depth + count);
    const actual = Array.from(await read(page));
    const reactions = actual.filter(position => position?.kind === 'reaction').length;
    if (actual.length !== count || reactions !== (arm === 'A' ? count / 2 : 0) ||
        actual.some((position, index) => position?.seq !== afterSeq + index + 1 || position.kind !== kinds[index])) {
      throw new Error(`Cell b fixture mismatch at ${channel.name}/${surface}/${depth}`);
    }
    const record = { channel: channel.name, id: channel.id, tail: channel.tail, surface, limit, afterSeq, count, reactions };
    hash.update(JSON.stringify([record, actual.map(({ seq, kind }) => [seq, kind])]));
    evidence.push(record);
  }
  return { seed, sha256: hash.digest('hex'), pages: evidence };
}
