import { config } from './config.ts';
import type { ChannelEventPage, Message, ServerEvent, TimelinePage } from '../../web/src/api-schema.d.ts';
import type { MixedPage } from './mixed-overlay.ts';
import type { ReplayFixture } from './replay-fixture.ts';
import type { RequestOutcome } from './requests.ts';

export type Position = RequestOutcome['positions'][number] & { kind: 'create' | 'reaction'; bytes: number };
export type PageRead = { outcome: RequestOutcome; positions: Position[]; ms?: number };
const validMessage = (message: Message | undefined, channel: string) =>
  message?.channel_id === channel && typeof message.id === 'string' && typeof message.deleted === 'boolean' &&
  (message.deleted || typeof message.body === 'string') && Number.isSafeInteger(message.created_seq);

function position(event: ServerEvent, channel: string, bytes: number): Position {
  if (event.type === 'message' && event.kind === 'reaction') {
    return { seq: event.seq, kind: 'reaction', bytes,
      hydrated: event.channel_id === channel && typeof event.message_id === 'string' &&
        Number.isSafeInteger(event.reactions_version) && (event.deleted === true ||
          (event.deleted === false && Array.isArray(event.reactions) && event.reactions.length === 20 &&
            event.reactions.every(value => typeof value.emoji === 'string' && Number.isSafeInteger(value.count) && value.count > 0))) };
  }
  return { seq: event.type === 'message' ? event.seq : NaN, kind: 'create', bytes: 0,
    hydrated: event.type === 'message' && event.kind === 'create' && validMessage(event.message, channel) };
}

function url(base: string, fixture: ReplayFixture, suffix: string) {
  return `${base}/api/v1/orgs/${fixture.organization}${suffix}`;
}

export async function readRest(base: string, fixture: ReplayFixture, page: MixedPage, reader: number, timed: boolean): Promise<PageRead> {
  const { channel, limit, afterSeq } = page;
  const surface = limit === 50 ? 'rest-50' : 'rest-200';
  const start = timed ? performance.now() : 0;
  let status = 0, ms;
  let positions: Position[] = [];
  let transportError = false;
  try {
    const response = await fetch(url(base, fixture,
      `/channels/${channel.id}/events?${surface === 'rest-200' ? 'limit=200&' : ''}after_seq=${afterSeq}&history_generation=${fixture.generation}`),
    { headers: { Authorization: 'Bearer ' + fixture.tokens[reader] }, redirect: 'error', signal: AbortSignal.timeout(12000) });
    status = response.status;
    const body = await response.text();
    if (timed) ms = performance.now() - start;
    if (status === 200) positions = (JSON.parse(body) as ChannelEventPage).events
      .map(event => position(event, channel.id, Buffer.byteLength(JSON.stringify(event))));
  } catch {
    transportError = true;
    if (timed && ms === undefined) ms = performance.now() - start;
  }
  return { outcome: { surface, status, afterSeq, positions, transportError, throughSeq: channel.tail, requested: limit }, positions, ms };
}

const websocketTimeout = 12000;

export async function openReplaySocket(base: string, fixture: ReplayFixture, reader: number) {
  const socket = new WebSocket(url(base, fixture, '/ws').replace(/^http/, 'ws'),
    { headers: { Authorization: 'Bearer ' + fixture.tokens[reader] } } as unknown as string[]);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener('open', () => resolve(), { once: true });
      socket.addEventListener('error', () => reject(new Error('WebSocket handshake failed')), { once: true });
      socket.addEventListener('close', () => reject(new Error('WebSocket closed before handshake')), { once: true });
      AbortSignal.timeout(websocketTimeout).addEventListener('abort', () => reject(new Error('WebSocket handshake timed out')), { once: true });
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  return socket;
}

export function readSocket(socket: WebSocket, fixture: ReplayFixture, page: MixedPage, timed: boolean): Promise<PageRead> {
  const { channel, afterSeq, depth } = page;
  return new Promise(resolve => {
    const positions: Position[] = [];
    const listeners = new AbortController();
    const options = { signal: listeners.signal };
    const start = timed ? performance.now() : 0;
    const finish = (caughtUpSeq: number | null) => {
      const ms = timed ? performance.now() - start : undefined;
      clearTimeout(timer);
      listeners.abort();
      resolve({ positions, ms, outcome: { surface: 'websocket', afterSeq, positions, caughtUpSeq,
        expectedDepth: depth, transportError: caughtUpSeq !== channel.tail } });
    };
    const timer = setTimeout(() => finish(null), websocketTimeout);
    socket.addEventListener('error', () => finish(null), options);
    socket.addEventListener('close', () => finish(null), options);
    socket.addEventListener('message', message => {
      try {
        const body = String(message.data);
        const event = JSON.parse(body) as ServerEvent;
        if (event.type === 'subscribed' && event.channel_id === channel.id) finish(event.caught_up_seq);
        else if (event.type === 'message') positions.push(position(event, channel.id, Buffer.byteLength(body)));
        else if (event.type === 'error' || event.type === 'channel_access_lost') finish(null);
      } catch {
        finish(null);
      }
    }, options);
    try {
      socket.send(JSON.stringify({ type: 'subscribe', channel_id: channel.id, after_seq: afterSeq, history_generation: fixture.generation }));
    } catch {
      finish(null);
    }
  });
}

// Control frames are ordered on each socket. Unsubscribe has no acknowledgement.
export function unsubscribe(socket: WebSocket, channel: string) {
  socket.send(JSON.stringify({ type: 'unsubscribe', channel_id: channel }));
}

export async function readTimeline(base: string, fixture: ReplayFixture, channel: string, reader: number, timed: boolean) {
  const start = timed ? performance.now() : 0;
  const limit = config.replay.budgets.every.timelineLimit;
  const response = await fetch(url(base, fixture, `/channels/${channel}/timeline?limit=${limit}`), {
    headers: { Authorization: 'Bearer ' + fixture.tokens[reader] }, signal: AbortSignal.timeout(12000), redirect: 'error',
  });
  const body = await response.text();
  const ms = timed ? performance.now() - start : undefined;
  if (response.status !== 200 || (JSON.parse(body) as TimelinePage).items?.length !== limit)
    throw new Error('Incomplete timeline page');
  return ms;
}
