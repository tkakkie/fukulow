// #530: configuration and socket-to-Channel placement for the manual 512-subscription burst (load/subscriptions.ts).
// Pure: no k6 or Node imports, so node --test exercises it directly.

/** Production per-Account socket cap (server/src/realtime/limits.rs, SocketLimits::default). */
export const ACCOUNT_SOCKET_CAP = 32;
/** Server aggregates (metrics, admission_rejected) are emitted every 60 s (observability::INTERVAL). */
export const AGGREGATE_INTERVAL_SECONDS = 60;

export type SubscriptionConfig = {
  sockets: number; channels: number; popularChannels: number; concentratedPercent: number;
  handshakeConcurrency: number; outcomeTimeoutSeconds: number; barrierHoldSeconds: number; socketsPerAccount: number;
};
export type Group = 'concentrated' | 'spread';
export type Placement = { channel: number; group: Group };

function integer(env: Record<string, string | undefined>, name: string, fallback: number, min: number, max: number): number {
  const value = env[name];
  if (value === undefined || value === '') return fallback;
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) < min || Number(value) > max) {
    throw new Error(`${name} must be an integer in ${min}..${max}`);
  }
  return Number(value);
}

export function subscriptionConfig(env: Record<string, string | undefined>): SubscriptionConfig {
  const channels = integer(env, 'CHANNELS', 32, 1, 10_000);
  return {
    sockets: integer(env, 'SUBSCRIPTION_SOCKETS', 512, 1, 12_000),
    channels,
    popularChannels: integer(env, 'POPULAR_CHANNELS', Math.min(4, channels), 1, channels),
    concentratedPercent: integer(env, 'CONCENTRATED_PERCENT', 50, 0, 100),
    handshakeConcurrency: integer(env, 'HANDSHAKE_CONCURRENCY', 32, 1, 12_000),
    outcomeTimeoutSeconds: integer(env, 'OUTCOME_TIMEOUT_SECONDS', 30, 1, 600),
    // Longer than one aggregate interval so a server aggregate falls between the barrier and the burst.
    barrierHoldSeconds: integer(env, 'BARRIER_HOLD_SECONDS', AGGREGATE_INTERVAL_SECONDS + 5, 1, 600),
    socketsPerAccount: integer(env, 'SOCKETS_PER_ACCOUNT', ACCOUNT_SOCKET_CAP, 1, ACCOUNT_SOCKET_CAP),
  };
}

/** Sockets that target the popular Channels; the rest spread over every Channel. */
export function concentratedSockets(config: Pick<SubscriptionConfig, 'sockets' | 'concentratedPercent'>): number {
  return Math.round(config.sockets * config.concentratedPercent / 100);
}

// Concentrated sockets are interleaved evenly through the launch order (Bresenham), so neither group
// is launched first and each Account (a contiguous socket range) holds both groups.
export function placements(config: SubscriptionConfig): Placement[] {
  const concentrated = concentratedSockets(config);
  let popular = 0, spread = 0;
  return Array.from({ length: config.sockets }, (_, socket) => {
    const isConcentrated = Math.floor((socket + 1) * concentrated / config.sockets) > Math.floor(socket * concentrated / config.sockets);
    return isConcentrated
      ? { channel: popular++ % config.popularChannels, group: 'concentrated' as const }
      : { channel: spread++ % config.channels, group: 'spread' as const };
  });
}

/** Distinct (Account, Channel) pairs the plan uses; socket s belongs to Account floor(s / socketsPerAccount). */
export function accountChannelPairs(plan: readonly Placement[], socketsPerAccount: number): [number, number][] {
  const seen = new Set<string>();
  const pairs: [number, number][] = [];
  plan.forEach(({ channel }, socket) => {
    const account = Math.floor(socket / socketsPerAccount);
    const key = `${account}:${channel}`;
    if (!seen.has(key)) { seen.add(key); pairs.push([account, channel]); }
  });
  return pairs;
}
