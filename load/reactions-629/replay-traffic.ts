import type { Stack } from '../slice5/stack.ts';
import { config, type Arm } from './config.ts';
import { openReplaySocket, readRest, readSocket, unsubscribe, type PageRead } from './http-replay.ts';
import type { MixedPage } from './mixed-overlay.ts';
import { refillProbe } from './refill-probe.ts';
import type { ReplayFixture } from './replay-fixture.ts';
import type { ReplayUnit } from './replay-schedule.ts';
import { incompleteRequest } from './requests.ts';

const { readers, timedRequestsPerBlock, discardedWarmupsPerReaderPerBlock: warmups,
  websocketSchedule: { socketsPerAccount, pagesPerAccount }, protocolBatchSize } = config.replay;
const accountsPerLane = Math.ceil((warmups + timedRequestsPerBlock / readers) / pagesPerAccount);

export function socketSlot(cohort: number, lane: number, ordinal: number) {
  if (ordinal < 0 || ordinal >= accountsPerLane * pagesPerAccount) throw new Error('WebSocket schedule exceeded its Account allocation');
  const account = Math.floor(ordinal / pagesPerAccount);
  return { reader: (cohort * readers + lane) * accountsPerLane + account, account, socket: ordinal % socketsPerAccount };
}

async function withSockets<T>(base: string, fixture: ReplayFixture, readerIds: readonly number[], count: number,
  run: (sockets: WebSocket[][]) => Promise<T>) {
  const opened = await Promise.all(readerIds.map(reader =>
    Promise.allSettled(Array.from({ length: count }, () => openReplaySocket(base, fixture, reader)))));
  const sockets = opened.map(result => result.flatMap(value => value.status === 'fulfilled' ? [value.value] : []));
  try {
    if (sockets.some(group => group.length !== count)) throw new Error('WebSocket handshake failed');
    return await run(sockets);
  } finally {
    for (const group of sockets) for (const socket of group) socket.close();
  }
}

async function withReplaySockets<T>(stack: Stack, fixture: ReplayFixture, cohort: number,
  run: (socketFor: (lane: number, ordinal: number) => WebSocket) => Promise<T>) {
  const ids = Array.from({ length: readers * accountsPerLane }, (_, index) => cohort * readers * accountsPerLane + index);
  return withSockets(stack.base, fixture, ids, socketsPerAccount, sockets => run((lane, ordinal) => {
    const { reader, socket } = socketSlot(cohort, lane, ordinal);
    return sockets[reader - ids[0]][socket];
  }));
}

async function readSubscription(socket: WebSocket, fixture: ReplayFixture, page: MixedPage, timed: boolean) {
  const result = await readSocket(socket, fixture, page, timed);
  // The next subscribe on this socket is a fresh subscription.
  if (!incompleteRequest(result.outcome)) unsubscribe(socket, page.channel.id);
  return result;
}

export async function readPage(stack: Stack, arm: Arm, fixture: ReplayFixture, page: MixedPage, reader = 0) {
  if (page.surface === 'shared-refill') return refillProbe(stack, arm, fixture, page).probe();
  if (page.surface !== 'websocket') return readRest(stack.base, fixture, page, reader, false);
  return withSockets(stack.base, fixture, [reader], 1, sockets => readSocket(sockets[0][0], fixture, page, false));
}

export async function withReplayTraffic<T>(stack: Stack, arm: Arm, fixture: ReplayFixture, unit: ReplayUnit,
  cohort: number, run: (traffic: (count: number, offset: number, timed: boolean) => Promise<PageRead[]>) => Promise<T>) {
  const readerTraffic = (socketFor?: (lane: number, ordinal: number) => WebSocket) => run(async (count, offset, timed) => {
    const groups = await Promise.all(Array.from({ length: readers }, async (_, lane) => {
      const samples: PageRead[] = [];
      for (let iteration = 0; iteration < count; iteration++) {
        const ordinal = offset + iteration;
        const page = unit.page(lane, ordinal);
        samples.push(socketFor ? await readSubscription(socketFor(lane, ordinal), fixture, page, timed)
          : await readRest(stack.base, fixture, page, cohort * readers + lane, timed));
      }
      return samples;
    }));
    return groups.flat();
  });
  if (unit.surface === 'shared-refill') {
    const probe = refillProbe(stack, arm, fixture, unit.page(0, 0));
    return run(async count => Array.from({ length: count }, probe.probe));
  }
  if (unit.surface === 'websocket') return withReplaySockets(stack, fixture, cohort, readerTraffic);
  return readerTraffic();
}

export type SerialPage = () => PageRead | Promise<PageRead>;

// Each batch is captured before Docker rotates the duration log. Requests
// remain strictly serial, in the same lane and cursor order.
export async function withSerialReplayPages(stack: Stack, arm: Arm, fixture: ReplayFixture, unit: ReplayUnit,
  cohort: number, visit: (pages: readonly SerialPage[]) => Promise<void>) {
  const run = async (socketFor?: (lane: number, ordinal: number) => WebSocket) => {
    const refill = unit.surface === 'shared-refill' ? refillProbe(stack, arm, fixture, unit.page(0, warmups)) : null;
    const pages = Array.from({ length: timedRequestsPerBlock }, (_, index): SerialPage => {
      if (refill) return refill.probe;
      const perLane = timedRequestsPerBlock / readers;
      const lane = Math.floor(index / perLane);
      const ordinal = warmups + index % perLane;
      const page = unit.page(lane, ordinal);
      return socketFor ? () => readSubscription(socketFor(lane, ordinal), fixture, page, false)
        : () => readRest(stack.base, fixture, page, cohort * readers + lane, false);
    });
    for (let i = 0; i < pages.length; i += protocolBatchSize) await visit(pages.slice(i, i + protocolBatchSize));
  };
  if (unit.surface === 'websocket') await withReplaySockets(stack, fixture, cohort, run);
  else await run();
}
