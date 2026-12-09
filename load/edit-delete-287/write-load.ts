import { setTimeout as delay } from 'node:timers/promises';
import { bodies, type BodyKind } from './bodies.ts';
import type { Fixture } from './fixture.ts';
import { openLoop, write, type Accepted, type RequestSample } from './traffic.ts';
import type { Positioned } from './workload.ts';
import type { RunStack } from './stack.ts';
import type { Operation } from './plan.ts';

export type Context = {stack: RunStack; fixture: Fixture; generation: string; signal: AbortSignal};
export type Sender = ReturnType<typeof sender>;

export function sender({stack, fixture, generation, signal}: Context) {
  const target = fixture.targets();
  const lengths = {typical: bodies('typical'), maximum: bodies('maximum'), expansion: bodies('expansion')};
  return (slot: Positioned, kind: BodyKind) => {
    const {operation, channel, member} = slot;
    const [old, replacement] = lengths[kind];
    const hit = operation === 'send' ? undefined : target[kind](member, channel);
    return write(stack.base, fixture.organization, {operation, generation, channel: fixture.channels[channel],
      member: fixture.members[member], token: fixture.tokens[member],
      body: operation === 'delete' ? undefined : operation === 'send' ? old : replacement,
      target: hit && {id: hit.id, version: hit.version, created_seq: hit.version}}, signal);
  };
}

export async function fixed(context: Context, send: Sender, slots: Positioned[], kind: BodyKind,
  rates: Partial<Record<Operation, number>>, duration: number, zero = performance.now() + 100) {
  const requests: RequestSample[] = [], accepted: {entry: Accepted; slot: Positioned}[] = [];
  const bySlot = new Map(slots.map(slot => [`${slot.operation}/${slot.atMs}`, slot]));
  await openLoop(slots, rates, context.signal, (_slot, i) => send(slots[i], kind), (row, entry) => {
    requests.push(row);
    if (entry) accepted.push({entry, slot: bySlot.get(`${row.operation}/${row.scheduledMs}`)!});
  }, zero);
  const remaining = zero + duration - performance.now();
  if (remaining > 0) await delay(Math.ceil(remaining), undefined, {signal: context.signal});
  return {requests, accepted, zero};
}
