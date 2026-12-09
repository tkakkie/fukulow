import { EventEmitter, once } from 'node:events';
import type { MessageStateEvent, ServerEvent, Subscribe, Subscribed } from '../../web/src/api-schema.d.ts';

export async function watchChannel(base: string, organization: string, channel: string, generation: string,
  cursor: number, token: string, signal: AbortSignal, onFrame?: (event: MessageStateEvent, atMs: number) => void) {
  const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/api/v1/orgs/${organization}/ws`,
    {headers: {Authorization: `Bearer ${token}`}} as unknown as string[]);
  const progress = new EventEmitter();
  const listeners = new AbortController();
  const options = {signal: listeners.signal};
  const frames: {event: MessageStateEvent; atMs: number}[] = [];
  let received = 0;
  let opened = false, failure: Error | undefined, acknowledgement: Subscribed | undefined;
  let acknowledgedAt: number | undefined;
  const wake = () => progress.emit('progress');
  const fail = (message: string) => { failure ??= new Error(message); wake(); };
  socket.addEventListener('open', () => { opened = true; wake(); }, options);
  socket.addEventListener('close', () => fail('Watcher closed unexpectedly'), options);
  socket.addEventListener('error', () => fail('Watcher transport error'), options);
  socket.addEventListener('message', ({data}) => {
    try {
      const atMs = performance.now();
      const event = JSON.parse(String(data)) as ServerEvent;
      if (event.type === 'subscribed') {
        if (acknowledgement || event.channel_id !== channel || event.history_generation !== generation) {
          throw new Error('Unexpected subscription acknowledgement');
        }
        acknowledgement = event;
        acknowledgedAt = atMs;
      } else if (event.type === 'message') {
        if (event.kind === 'move' || event.kind === 'reaction' || event.message.channel_id !== channel ||
            !Number.isSafeInteger(event.seq) || event.seq !== cursor + received + 1) {
          throw new Error('Unexpected Message event');
        }
        received++;
        if (onFrame) onFrame(event, atMs);
        else frames.push({event, atMs});
      } else if (event.type === 'error' || event.type === 'channel_access_lost') {
        throw new Error('Subscription refused or lost');
      }
      wake();
    } catch (error) { fail(error instanceof Error ? error.message : 'Invalid WebSocket frame'); }
  }, options);

  const wait = async (ready: () => boolean) => {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
    for (;;) {
      deadline.throwIfAborted();
      if (failure) throw failure;
      if (ready()) return;
      await once(progress, 'progress', {signal: deadline});
    }
  };
  const close = () => { listeners.abort(); socket.close(); };
  try {
    await wait(() => opened);
    const subscribe: Subscribe = {type: 'subscribe', channel_id: channel, history_generation: generation, after_seq: cursor};
    const requestedAt = performance.now();
    socket.send(JSON.stringify(subscribe));
    await wait(() => acknowledgement !== undefined);
    return {
      acknowledged: acknowledgement!.caught_up_seq, replayMs: acknowledgedAt! - requestedAt, frames, close,
      async received(count: number) { await wait(() => received >= count); return frames.slice(0, count); },
    };
  } catch (error) {
    close();
    throw error;
  }
}
