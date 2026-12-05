import { replayPosition } from '../slice5/config.ts';
import { config, type Cell, type Surface } from './config.ts';

// Reader and iteration are zero-based. Repeat the schedule in every block.
export function cursorDepth(
  cell: Cell, surface: Surface, channelSize: number, range: 'recent' | 'deep', reader: number, iteration: number,
): number {
  const schedule = config.replay.cursorSchedule;
  if (cell === 'a') {
    if (surface === 'websocket') return schedule.a.websocketDepth;
    if (surface === 'shared-refill') return schedule.a.sharedRefillDepth;
    const { window, limit } = schedule.a.rest;
    return channelSize - replayPosition(channelSize, window, limit, range, reader, iteration);
  }
  if (cell === 'f') return config.replay.cells.f.overlayPositions;
  const depths: readonly number[] = schedule.expanded.depths[surface];
  return depths[iteration % depths.length];
}
