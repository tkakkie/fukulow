import { fixedSlots, fixtureMessages, g12, g3, g4a, g4b, operations, watcherChannel, type Operation, type Slot } from './plan.ts';

export const scale = (smoke: boolean) => smoke ? {
  messages: 120, members: 6, channels: 2, writes: {
    typical: {count: 2, rate: 5, members: 2}, maximum: {count: 2, rate: 2, members: 2},
  }, impact: {warmupSeconds: 2, measuredSeconds: 2, sockets: 6, senders: 4, channels: 2, sendRate: 4, editRate: 1, deleteRate: 1},
  peak: {count: 32, inFlight: 2, channels: 2, members: 6},
  steady: {warmupSeconds: 2, measuredSeconds: 2, lanes: g4b.lanes.map(lane => ({...lane, members: 6}))},
  replay: {positions: 4, reads: 2}, diagnosticWrites: 2,
} : {
  messages: fixtureMessages, members: g4a.members, channels: g3.channels, writes: g12,
  impact: {...g3, senders: g3.sends[0].members, sendRate: g3.sends[0].rate,
    editRate: g3.mutations[0].rate, deleteRate: g3.mutations[1].rate},
  peak: g4a, steady: g4b, replay: {positions: 1000, reads: 1000}, diagnosticWrites: 20,
};
export type Scale = ReturnType<typeof scale>;
export type Positioned = Slot & {channel: number};
export type Size = keyof typeof g12;

export function blockSlots(profile: Scale, size: Size, operation: Operation, diagnostic = false): Positioned[] {
  const {count, rate, members} = profile.writes[size];
  return fixedSlots([{operation, rate, members, firstMember: 0}], 0, (diagnostic ? profile.diagnosticWrites : count) / rate)
    .map(slot => ({...slot, channel: slot.member % profile.channels}));
}

export function impactLanes(profile: Scale, mixed: boolean) {
  const {sendRate, senders, editRate, deleteRate, sockets} = profile.impact;
  const sends = [{operation: 'send' as const, rate: sendRate, members: senders, firstMember: 0}];
  return mixed ? [...sends, {operation: 'edit' as const, rate: editRate, members: sockets - senders, firstMember: senders},
    {operation: 'delete' as const, rate: deleteRate, members: sockets - senders, firstMember: senders}] : sends;
}

export function impactSlots(profile: Scale, mixed: boolean): Positioned[] {
  const {warmupSeconds, measuredSeconds, channels} = profile.impact;
  return fixedSlots(impactLanes(profile, mixed), warmupSeconds, measuredSeconds, g3.tailSeconds)
    .map(slot => ({...slot, channel: channels === g3.channels ? watcherChannel(slot.member) : slot.member % channels}));
}

export function peakSlot(profile: Scale, operation: Operation, index: number): Positioned {
  return {operation, member: index % profile.peak.members, channel: index % profile.peak.channels, atMs: 0, measured: true};
}

export function steadySlots(profile: Scale): Positioned[] {
  const {lanes, warmupSeconds, measuredSeconds} = profile.steady;
  return fixedSlots(lanes, warmupSeconds, measuredSeconds).map(slot => ({...slot, channel: slot.member % profile.channels}));
}

export function targetCapacity(profile: Scale) {
  const capacities = new Map<string, number>();
  const demand = (kind: string, slots: Positioned[]) => {
    const counts = new Map<string, number>();
    for (const {operation, channel, member} of slots) {
      if (operation === 'send') continue;
      const key = `${kind}/${channel}/${member}`;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    for (const [key, count] of counts) capacities.set(key, Math.max(count, capacities.get(key) ?? 0));
  };
  for (const size of ['typical', 'maximum'] as const) {
    demand(size, operations.flatMap(operation => blockSlots(profile, size, operation)));
    for (const operation of ['edit', 'delete'] as const) demand(size, blockSlots(profile, size, operation, true));
  }
  demand('typical', impactSlots(profile, true));
  demand('maximum', steadySlots(profile));
  const peak = Array.from({length: profile.peak.count}, (_, index) => peakSlot(profile, 'edit', index));
  demand('maximum', peak);
  demand('expansion', peak);
  demand('typical', Array.from({length: profile.replay.positions}, (_, index) =>
    ({operation: 'edit', member: index % profile.members, channel: 0, atMs: 0, measured: false})));
  return [...capacities].map(([key, count]) => {
    const [kind, channel, member] = key.split('/');
    return {kind, channel: Number(channel), member: Number(member), count};
  });
}
