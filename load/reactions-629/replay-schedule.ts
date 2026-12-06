import { config, type Cell, type Surface } from './config.ts';
import { cursorDepth } from './cursors.ts';
import type { MixedPage } from './mixed-overlay.ts';
import type { ReplayFixture } from './replay-fixture.ts';

const { cells, cursorSchedule, surfaces } = config.replay;
export const replayPoints = [
  { cell: 'a', reactors: 0 }, { cell: 'b', reactors: cells.b.reactors }, { cell: 'c', reactors: cells.c.reactors },
  ...cells.d.reactors.map(reactors => ({ cell: 'd' as const, reactors })),
  { cell: 'e', reactors: cells.e.reactors }, { cell: 'f', reactors: 0 },
] as const satisfies readonly { cell: Cell; reactors: number }[];

export function replayUnits(cell: Cell, fixture: ReplayFixture) {
  const cases = cell === 'a' ? cursorSchedule.a.channels : cursorSchedule.expanded.channels;
  return cases.flatMap(label => Object.keys(surfaces).map(surface => {
    const channel = fixture.cases.find(item => item.name === label.split('-')[0]);
    if (!channel) throw new Error(`Missing Channel case ${label}`);
    const page = (reader: number, iteration: number): MixedPage => {
      const range = label.endsWith('-deep') ? 'deep' : 'recent';
      const depth = cursorDepth(cell, surface as Surface, channel.tail, range, reader, iteration);
      return { channel, surface: surface as Surface, limit: surfaces[surface as Surface].limit, depth, afterSeq: channel.tail - depth };
    };
    return { label, surface: surface as Surface, page };
  }));
}

export type ReplayUnit = ReturnType<typeof replayUnits>[number];
