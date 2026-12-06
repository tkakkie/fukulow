import type { Stack } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';
import { openReplaySocket, readRest, readSocket, unsubscribe, type PageRead } from './http-replay.ts';
import type { MixedPage } from './mixed-overlay.ts';
import { refillProbe } from './refill-probe.ts';
import type { ReplayFixture } from './replay-fixture.ts';
import type { ReplayUnit } from './replay-schedule.ts';
import { incompleteRequest } from './requests.ts';

async function withSockets<T>(base: string, fixture: ReplayFixture, readers: readonly number[], count: number,
  run: (sockets: WebSocket[][]) => Promise<T>) {
  const opened = await Promise.allSettled(readers.map(async reader =>
    Promise.allSettled(Array.from({ length: count }, () => openReplaySocket(base, fixture, reader)))));
  const sockets = opened.map(result => result.status === 'fulfilled'
    ? result.value.flatMap(value => value.status === 'fulfilled' ? [value.value] : []) : []);
  try {
    if (sockets.some(group => group.length !== count)) throw new Error('WebSocket handshake failed');
    return await run(sockets);
  } finally {
    for (const group of sockets) for (const socket of group) socket.close();
  }
}

export async function readPage(stack: Stack, arm: Arm, fixture: ReplayFixture, page: MixedPage, reader = 0) {
  if (page.surface === 'shared-refill') return refillProbe(stack, arm, fixture, page).probe();
  if (page.surface !== 'websocket') return readRest(stack.base, fixture, page, reader, false);
  return withSockets(stack.base, fixture, [reader], 1, sockets => readSocket(sockets[0][0], fixture, page, false));
}

export async function withReplayTraffic<T>(stack: Stack, arm: Arm, fixture: ReplayFixture, unit: ReplayUnit,
  cohort: number, run: (traffic: (count: number, offset: number, timed: boolean) => Promise<PageRead[]>) => Promise<T>) {
  const readers = Array.from({ length: config.replay.readers }, (_, index) => cohort * config.replay.readers + index);
  const readerTraffic = (sockets?: WebSocket[][]) => run(async (count, offset, timed) => {
    const groups = await Promise.all(readers.map(async (reader, lane) => {
      const samples: PageRead[] = [];
      for (let iteration = 0; iteration < count; iteration++) {
        const page = unit.page(lane, offset + iteration);
        if (sockets) {
          // Two sockets keep even a 250-request block below the per-socket control burst.
          const socket = sockets[lane][(offset + iteration) % sockets[lane].length];
          const result = await readSocket(socket, fixture, page, timed);
          samples.push(result);
          if (!incompleteRequest(result.outcome)) unsubscribe(socket, page.channel.id);
        } else {
          samples.push(await readRest(stack.base, fixture, page, reader, timed));
        }
      }
      return samples;
    }));
    return groups.flat();
  });
  if (unit.surface === 'shared-refill') {
    return run(async count => Array.from({ length: count }, () => refillProbe(stack, arm, fixture, unit.page(0, 0)).probe()));
  }
  if (unit.surface === 'websocket') return withSockets(stack.base, fixture, readers, 2, readerTraffic);
  return readerTraffic();
}

// Serial requests give each log interval a single page, with WebSocket handshakes outside the markers.
export async function withSerialReplayPages(stack: Stack, arm: Arm, fixture: ReplayFixture, unit: ReplayUnit,
  cohort: number, visit: (read: () => PageRead | Promise<PageRead>) => Promise<void>) {
  const { readers, discardedWarmupsPerReaderPerBlock: offset, timedRequestsPerBlock: count } = config.replay;
  if (unit.surface === 'shared-refill') {
    const refill = refillProbe(stack, arm, fixture, unit.page(0, offset));
    for (let i = 0; i < count; i++) await visit(refill.probe);
    return;
  }
  const readerIds = Array.from({ length: readers }, (_, lane) => cohort * readers + lane);
  const run = async (sockets?: WebSocket[][]) => {
    for (const [lane, reader] of readerIds.entries()) {
      for (let i = offset; i < offset + count / readers; i++) {
        const page = unit.page(lane, i);
        await visit(async () => {
          if (!sockets) return readRest(stack.base, fixture, page, reader, false);
          const socket = sockets[lane][i % sockets[lane].length];
          const result = await readSocket(socket, fixture, page, false);
          if (!incompleteRequest(result.outcome)) unsubscribe(socket, page.channel.id);
          return result;
        });
      }
    }
  };
  if (unit.surface === 'websocket') await withSockets(stack.base, fixture, readerIds, 2, run);
  else await run();
}
