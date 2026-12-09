export const operations = ['send', 'edit', 'delete'] as const;
export type Operation = typeof operations[number];
export type Mode = 'rehearsal' | 'formal';
export type Lane = {operation: Operation; rate: number; members: number; firstMember: number};
export type Slot = {atMs: number; operation: Operation; member: number; measured: boolean};

export const fixtureMessages = 1_000_000;
export const defaultPool = {general: 14, preflight: 2, writers: 4, acquireTimeoutMs: 5000};
export const s6 = {initial: 10, refillPerSecond: 1};
export const resources = {appCpu: 8, appMemoryGiB: 4, dbCpu: 8, dbMemoryGiB: 32};
export const g12 = {
  typical: {count: 1000, rate: 5, members: 20},
  maximum: {count: 1000, rate: 1, members: 20},
};
export const poolCutToleranceMs = 2000;
export const g3 = {warmupSeconds: 120, measuredSeconds: 300, tailSeconds: poolCutToleranceMs / 1000 + 1,
  sockets: 350, channels: 20,
  sends: [{operation: 'send', rate: 100, members: 300, firstMember: 0}] satisfies Lane[],
  mutations: [{operation: 'edit', rate: 5, members: 50, firstMember: 300},
    {operation: 'delete', rate: 2, members: 50, firstMember: 300}] satisfies Lane[],
};
export const g4a = {count: 2000, inFlight: 16, channels: 16, members: 1000};
export const g4b = {warmupSeconds: 300, measuredSeconds: 900,
  lanes: [{operation: 'edit', rate: 2, members: 100, firstMember: 0},
    {operation: 'delete', rate: 0.5, members: 100, firstMember: 0},
    {operation: 'send', rate: 0.5, members: 100, firstMember: 0}] satisfies Lane[],
};

export const watcherChannel = (member: number) => member % g3.channels;

export function rotate<T>(arms: readonly T[], round: number) {
  const offset = round % arms.length;
  return [...arms.slice(offset), ...arms.slice(0, offset)];
}

export function schedule(mode: Mode) {
  return Array.from({length: mode === 'formal' ? 5 : 1}, (_, round) => ({round: round + 1,
    writes: rotate(operations, round), sendImpact: rotate(['send-only', 'mixed'] as const, round),
    replay: rotate(['send-only', 'mixed'] as const, round)}));
}

export const writeArms = (order: readonly Operation[]) =>
  (['G1', 'G2'] as const).flatMap(gate => order.map(operation => ({
    block: `${gate}-${operation}` as const, size: gate === 'G1' ? 'typical' as const : 'maximum' as const, operation,
  })));

export function fixedSlots(lanes: readonly Lane[], warmupSeconds: number, measuredSeconds: number, tailSeconds = 0): Slot[] {
  const endMs = (warmupSeconds + measuredSeconds) * 1000;
  const slots = lanes.flatMap(lane => Array.from({length: lane.rate * (warmupSeconds + measuredSeconds + tailSeconds)}, (_, i) => ({
    atMs: i * 1000 / lane.rate, operation: lane.operation, lane,
  }))).sort((a, b) => a.atMs - b.atMs);
  const next = new Map<number, number>();
  return slots.map(({atMs, operation, lane: {members, firstMember}}) => {
    const ordinal = next.get(firstMember) ?? 0;
    next.set(firstMember, ordinal + 1);
    return {atMs, operation, member: firstMember + ordinal % members, measured: atMs >= warmupSeconds * 1000 && atMs < endMs};
  });
}

export type Target = {id: string; member: number; channel: number; version: number};

export function targets(fixture: readonly Target[]) {
  const ids = new Set<string>();
  const available = new Map<string, Target[]>();
  for (const target of fixture) {
    if (ids.has(target.id)) throw new Error(`Repeated fixture Message ${target.id}`);
    ids.add(target.id);
    const key = `${target.member}/${target.channel}`;
    const queue = available.get(key) ?? [];
    queue.push(target);
    available.set(key, queue);
  }
  return (member: number, channel: number) => {
    const target = available.get(`${member}/${channel}`)?.pop();
    if (!target) throw new Error(`No unused target for Member ${member} in Channel ${channel}`);
    return target;
  };
}
