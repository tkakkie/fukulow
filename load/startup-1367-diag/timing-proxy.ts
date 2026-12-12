import assert from 'node:assert/strict';
import { requestId, requestIdHeader } from './timing-headers.ts';

// Annotate the pinned copy at the point that owns the response and its upstream timer.
export function annotateTimingProxy(source: string) {
  const anchor = '      const reply = await response\n';
  assert.equal(source.split(anchor).length, 2, 'Pinned capture proxy response anchor changed');
  return source.replace(anchor, anchor +
    `      Object.assign(entry, { requestId: reply.headers['${requestIdHeader}'], upstreamHeadersMs: startupNow() - requestAt })\n`);
}

export type TimingProxyRecord = {
  requestId: string;
  timing?: { upstreamMs: number; proxyMs: number; upstreamHeadersMs: number; proxyHeadersMs: number };
};

export function timingProxyRecord(record: {
  proxyMs: number | null; upstreamMs: number | null; outcome: string; status: number | null;
  startAt: number; headersAt: number | null;
}): TimingProxyRecord[] {
  const id = requestId('requestId' in record ? record.requestId : undefined);
  const { proxyMs, upstreamMs } = record;
  if (!id) return [];
  const upstreamHeadersMs = 'upstreamHeadersMs' in record ? record.upstreamHeadersMs : undefined;
  const proxyHeadersMs = record.headersAt === null ? NaN : record.headersAt - record.startAt;
  const timing = record.outcome === 'response' && record.status === 200 &&
    proxyMs !== null && upstreamMs !== null && typeof upstreamHeadersMs === 'number' &&
    [proxyMs, upstreamMs, proxyHeadersMs, upstreamHeadersMs].every((ms) => Number.isFinite(ms) && ms >= 0)
    ? { proxyMs, upstreamMs, proxyHeadersMs, upstreamHeadersMs } : undefined;
  return [{ requestId: id, timing }];
}
