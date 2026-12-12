import { requestId } from './timing-headers.ts';
import type { CaddyRecord } from './timing-caddy.ts';
import type { Endpoint, TimingReplay } from './plan.ts';
import type { RequestSample } from './replay.ts';
import type { TimingProxyRecord } from './timing-proxy.ts';

export type TimingSet = TimingReplay & { round: number; warmup: boolean; requests: RequestSample[] };

export type TimingRow = {
  case: string;
  round: number;
  warmup: number;
  timing: number;
  requestId?: string;
  bytes: number;
  clientTtfbMs: number;
  clientMs: number;
  joined: number;
  appMs?: number;
  poolWaitMs?: number;
  checkouts?: number;
  holdMs?: number;
  appOtherMs?: number;
  proxyMs?: number;
  proxyUpstreamMs?: number;
  proxyHeadersMs?: number;
  proxyUpstreamHeadersMs?: number;
  caddyMs?: number;
  caddyUpstreamMs?: number;
  caddyUpstreamLatencyMs?: number;
  caddyStatus?: number;
  caddyBytes?: number;
  clientToProxyMs?: number;
  proxyToCaddyMs?: number;
  caddyToAppMs?: number;
  directToAppMs?: number;
  remainderMs?: number;
};

function uniqueIds<T>(rows: readonly T[], getId: (row: T) => string | undefined) {
  const byId = new Map<string, T | null>();
  for (const row of rows) {
    const id = getId(row);
    if (id) byId.set(id, byId.has(id) ? null : row);
  }
  return byId;
}

export function caseLabel(row: TimingReplay, endpoint: Endpoint) {
  const mode = row.mode === endpoint ? 'isolated' : row.mode;
  return `${row.route}/${row.target}/${mode}/${endpoint}`;
}

export function joinTiming(sets: readonly TimingSet[], proxy: readonly TimingProxyRecord[], caddy: readonly CaddyRecord[]) {
  const clients = uniqueIds(sets.flatMap(({ requests }) => requests), (row) => row.timing?.requestId);
  const proxyById = uniqueIds(proxy, (row) => row.requestId);
  const caddyById = uniqueIds(caddy, (row) => row.requestId);
  return sets.flatMap((set) => set.requests.map((request): TimingRow => {
    const id = requestId(request.timing?.requestId);
    // Client and proxy each subtract timestamps within their own clock. Caddy and app supply durations.
    const clientTtfbMs = request.headers - request.start;
    const clientMs = request.end - request.start;
    const row = {
      case: caseLabel(set, request.endpoint), round: set.round, warmup: Number(set.warmup),
      timing: Number(set.timing === 'on'), requestId: id, bytes: request.bytes, clientTtfbMs, clientMs,
    };
    if (set.timing === 'off') return { ...row, joined: Number(request.timing?.present === false) };

    const app = request.timing?.app;
    if (!id || !clients.get(id) || !app) return { ...row, joined: 0 };
    const { appMs, poolWaitMs, checkouts, holdMs } = app;
    const appFields = { appMs, poolWaitMs, checkouts, holdMs, appOtherMs: appMs - holdMs - poolWaitMs };
    if (set.target === 'direct') return {
      ...row, ...appFields, joined: 1,
      directToAppMs: clientTtfbMs - appMs,
    };

    const captured = proxyById.get(id)?.timing;
    const logged = caddyById.get(id)?.timing;
    if (!captured || !logged || appMs !== logged.app.appMs || poolWaitMs !== logged.app.poolWaitMs ||
        holdMs !== logged.app.holdMs || checkouts !== logged.app.checkouts || request.bytes !== logged.size) {
      return { ...row, ...appFields, joined: 0 };
    }
    const clientToProxyMs = clientTtfbMs - captured.proxyHeadersMs;
    const proxyToCaddyMs = captured.upstreamHeadersMs - logged.latency;
    const caddyToAppMs = logged.latency - appMs;
    return {
      ...row, ...appFields, joined: 1,
      proxyMs: captured.proxyMs, proxyUpstreamMs: captured.upstreamMs,
      proxyHeadersMs: captured.proxyHeadersMs, proxyUpstreamHeadersMs: captured.upstreamHeadersMs,
      caddyMs: logged.duration, caddyUpstreamMs: logged.upstream, caddyUpstreamLatencyMs: logged.latency,
      caddyStatus: logged.status, caddyBytes: logged.size,
      clientToProxyMs, proxyToCaddyMs, caddyToAppMs,
      remainderMs: clientTtfbMs - clientToProxyMs - proxyToCaddyMs - caddyToAppMs - appMs,
    };
  }));
}
