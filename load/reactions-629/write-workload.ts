import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { ErrorBody, Message, ReactionRequest, ReactionResponse, SendMessageRequest, ServerEvent } from '../../web/src/api-schema.d.ts';
import { config, type Arm } from './config.ts';
import type { WriteOrganization } from './write-fixture.ts';

const { durationSeconds, reactionsPerSecond, sendsPerSecond } = config.reclaim;
const endpoint = (base: string, org: WriteOrganization) => `${base}/api/v1/orgs/${org.organization}`;
const messages = (base: string, org: WriteOrganization) => `${endpoint(base, org)}/channels/${org.channel}/messages`;
const headers = (token: string) => ({ Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' });

export async function requireReactionWrites(base: string, org: WriteOrganization, signal: AbortSignal) {
  const response = await fetch(`${messages(base, org)}/${org.targets[0]}/reactions`, {
    method: 'POST', headers: headers(org.actors[0].token), body: '{}',
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  });
  const body = await response.json() as ErrorBody;
  if (response.status === 503 && body.error === 'reaction_writes_disabled') throw new Error('Candidate disables Reaction writes');
  if (response.status !== 400) throw new Error(`Could not verify Reaction write endpoint (HTTP ${response.status})`);
}

type Delivery = { seq: number; at: number } | null;
type Pending = { finish: () => void; delivered: Promise<Delivery> };

async function openPeer(base: string, org: WriteOrganization, signal: AbortSignal) {
  const socket = new WebSocket(endpoint(base, org).replace(/^http/, 'ws') + '/ws',
    { headers: headers(org.peer.token) } as unknown as string[]);
  const pending = new Map<string, Pending & { observe: (seq: number) => void }>();
  let fault: string | undefined;
  const close = () => socket.close();
  try {
    await new Promise<void>((resolve, reject) => {
      const handshake = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
      const fail = (reason: string) => {
        fault ??= reason;
        reject(new Error(reason));
        for (const item of pending.values()) item.finish();
      };
      const abort = () => fail('Write workload subscription timed out or was cancelled');
      handshake.addEventListener('abort', abort, { once: true });
      socket.addEventListener('error', () => fail('Write workload peer socket error'));
      socket.addEventListener('close', () => fail('Write workload peer socket closed'));
      socket.addEventListener('open', () => socket.send(JSON.stringify({
        type: 'subscribe', channel_id: org.channel, after_seq: org.tail, history_generation: org.generation,
      })), { once: true });
      socket.addEventListener('message', event => {
        try {
          const data = JSON.parse(String(event.data)) as ServerEvent;
          if (data.type === 'subscribed' && data.channel_id === org.channel && data.caught_up_seq === org.tail) {
            handshake.removeEventListener('abort', abort);
            resolve();
          } else if (data.type === 'message' && data.kind === 'create' && data.message.channel_id === org.channel) {
            pending.get(data.message.client_message_id)?.observe(data.seq);
          } else if (data.type === 'message' && data.kind === 'reaction' && data.channel_id === org.channel) {
            pending.get(data.operation_id)?.observe(data.seq);
          } else if (data.type === 'error' || data.type === 'channel_access_lost') {
            fail('Write workload peer subscription failed');
          }
        } catch {
          fail('Invalid write workload peer event');
        }
      });
    });
  } catch (error) {
    close();
    throw error;
  }
  return {
    close,
    fault: () => fault,
    expect(key: string) {
      let resolve!: (value: Delivery) => void;
      const delivered = new Promise<Delivery>(finish => { resolve = finish; });
      const complete = (value: Delivery) => {
        clearTimeout(timer);
        pending.delete(key);
        resolve(value);
      };
      const timer = setTimeout(() => complete(null), 10000);
      const entry = { delivered, finish: () => complete(null), observe: (seq: number) => complete({ seq, at: performance.now() }) };
      if (fault) entry.finish();
      else pending.set(key, entry);
      return entry;
    },
  };
}

export type WriteSamples = {
  sendAckMs: number[]; sendToPeerMs: number[]; reactionResponseMs: number[]; reactionToSubscriberMs: number[];
  issued: { send: number; reaction: number }; faults: Record<string, number>;
};

export async function prepareWriteWorkload(base: string, organizations: readonly WriteOrganization[], arm: Arm, signal: AbortSignal) {
  if (arm === 'A') await requireReactionWrites(base, organizations[0], signal);
  const sockets = await Promise.allSettled(organizations.map(org => openPeer(base, org, signal)));
  const peers = sockets.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
  const close = () => peers.forEach(peer => peer.close());
  if (peers.length !== organizations.length) {
    close();
    throw new Error('Could not subscribe every write workload peer');
  }

  return {
    close,
    async run(start: string): Promise<WriteSamples> {
      const samples: WriteSamples = {
        sendAckMs: [], sendToPeerMs: [], reactionResponseMs: [], reactionToSubscriberMs: [],
        issued: { send: 0, reaction: 0 }, faults: {},
      };
      const fault = (key: string) => { samples.faults[key] = (samples.faults[key] ?? 0) + 1; };
      const t0 = performance.now() + Date.parse(start) - Date.now();
      const stop = t0 + durationSeconds * 1000;
      const issue = async (kind: 'send' | 'reaction', index: number, rate: number, org: WriteOrganization, peer: typeof peers[number]) => {
        const key = randomUUID();
        const actor = org.actors[index % rate];
        const reaction = kind === 'reaction';
        const target = org.targets[Math.floor(index / rate)];
        const send: SendMessageRequest = { client_message_id: key, body: 'Load test message', history_generation: org.generation };
        const toggle: ReactionRequest = {
          operation_id: key, member_id: actor.id, history_generation: org.generation, emoji: '👍', present: true,
        };
        const pending = peer.expect(key);
        const sent = performance.now();
        samples.issued[kind]++;
        try {
          const response = await fetch(messages(base, org) + (reaction ? `/${target}/reactions` : ''), {
            method: 'POST', headers: headers(actor.token), body: JSON.stringify(reaction ? toggle : send),
            signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
          });
          const body = await response.text();
          const elapsed = performance.now() - sent;
          if (response.status !== (reaction ? 200 : 201)) {
            fault(`${kind} HTTP ${response.status}`);
            return;
          }
          const payload = JSON.parse(body) as ReactionResponse | Message;
          const seq = 'operation_id' in payload
            ? (reaction && payload.operation_id === key && payload.message_id === target ? payload.operation_event_seq : null)
            : (!reaction && payload.client_message_id === key && payload.channel_id === org.channel ? payload.created_seq : null);
          if (seq === null || !Number.isSafeInteger(seq)) {
            fault(`${kind} response identity`);
            return;
          }
          (reaction ? samples.reactionResponseMs : samples.sendAckMs).push(elapsed);
          const event = await pending.delivered;
          if (!event || seq !== event.seq) fault(`${kind} missing or mismatched peer delivery`);
          else (reaction ? samples.reactionToSubscriberMs : samples.sendToPeerMs).push(event.at - sent);
        } catch {
          fault(`${kind} transport or decode failure`);
        } finally {
          pending.finish();
        }
      };

      const streams = organizations.flatMap((org, i) => [
        { kind: 'send' as const, rate: org.sendsPerSecond, org, peer: peers[i], index: 0 },
        ...(arm === 'A' ? [{ kind: 'reaction' as const, rate: org.receiptsPerSecond, org, peer: peers[i], index: 0 }] : []),
      ]);
      if (streams.filter(stream => stream.kind === 'send').reduce((sum, stream) => sum + stream.rate, 0) !== sendsPerSecond ||
          (arm === 'A' && streams.filter(stream => stream.kind === 'reaction').reduce((sum, stream) => sum + stream.rate, 0) !== reactionsPerSecond))
        throw new Error('Write streams differ from preregistered rates');
      const inFlight = new Set<Promise<void>>();
      while (!signal.aborted && performance.now() < stop) {
        let next = stop;
        const now = performance.now();
        for (const stream of streams) {
          while (stream.index < durationSeconds * stream.rate && t0 + 1000 * stream.index / stream.rate <= now) {
            if (performance.now() >= stop) break;
            const request = issue(stream.kind, stream.index++, stream.rate, stream.org, stream.peer);
            inFlight.add(request);
            void request.finally(() => inFlight.delete(request));
          }
          next = Math.min(next, t0 + 1000 * stream.index / stream.rate);
        }
        await delay(Math.max(1, next - performance.now()), undefined, { signal }).catch(() => {});
      }
      await Promise.all(inFlight);
      for (const peer of peers) {
        const error = peer.fault();
        if (error) fault(error);
      }
      return samples;
    },
  };
}
