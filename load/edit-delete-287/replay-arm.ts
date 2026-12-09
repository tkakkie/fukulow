import type { ReplayEvidence } from './replay-evidence.ts';
import { checkReplay } from './correctness.ts';
import { replayMix } from './decisions.ts';
import { sender, type Context } from './write-load.ts';
import { watchChannel } from './watch.ts';
import { invalidEditedAt, type Accepted } from './traffic.ts';
import type { Operation } from './plan.ts';
import type { Scale } from './workload.ts';

export function replayOperations(positions: number, mixed: boolean, smoke: boolean): Operation[] {
  if (!mixed) return Array<Operation>(positions).fill('send');
  const mix = replayMix(smoke);
  if (!mix || !Object.values(mix).every(value => Number.isSafeInteger(value) && value > 0) ||
      mix.send + mix.edit + mix.delete !== positions) throw new Error('Missing or invalid G6 replay mix');
  // Interleave each kind over the replay span rather than clustering one kind at a page boundary.
  return (Object.keys(mix) as Operation[]).flatMap(operation => Array.from({length: mix[operation]}, (_, i) =>
    ({operation, at: i / mix[operation]}))).sort((a, b) => a.at - b.at).map(row => row.operation);
}

export async function replayArm(context: Context, profile: Scale, mixed: boolean, smoke: boolean) {
  const {stack, fixture, generation, signal} = context;
  const send = sender(context);
  const {positions, reads} = profile.replay;
  const ops = replayOperations(positions, mixed, smoke);
  const accepted: Accepted[] = [];
  const preparation = [];
  const channel = fixture.channels[0], head = fixture.heads[0];
  for (const [index, operation] of ops.entries()) {
    signal.throwIfAborted();
    const outcome = await send({operation, member: index % profile.members, channel: 0, atMs: 0, measured: false}, 'typical');
    preparation.push({operation, status: outcome.status, error: outcome.error});
    if (outcome.accepted) accepted.push(outcome.accepted);
  }
  const raw: ReplayEvidence = {latencyMs: [], errors: positions - accepted.length, positioned: accepted.length,
    counts: {send: 0, edit: 0, delete: 0}};
  let editedAtMismatch = false;
  for (const entry of accepted) raw.counts[entry.operation]++;
  if (!raw.errors) for (let i = 0; i < reads; i++) {
    signal.throwIfAborted();
    const token = fixture.tokens[i % profile.members];
    try {
      const client = await watchChannel(stack.base, fixture.organization, channel, generation, head, token, signal);
      try {
        if (client.acknowledged !== head + positions) throw new Error('Incomplete reconnect');
        checkReplay({events: client.frames.map(row => row.event), history_generation: generation, has_more: false}, head, accepted);
        raw.latencyMs.push(client.replayMs);
      } finally { client.close(); }
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.message === invalidEditedAt) editedAtMismatch = true;
      raw.errors++;
    }
  }
  return {accepted, editedAtMismatch, raw: {...raw, preparation}};
}

