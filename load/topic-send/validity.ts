import type { Cell } from './plan.ts';
import type { histogramSummary } from './timing.ts';

export const admissionCode = 'send admission unavailable';
export type Lane = {
  offered: number; attempted: number; accepted: number; dropped: number; clientTimeouts: number;
  p50: number | null; p95: number | null; p99: number | null;
  responses: { status: number; error: string; count: number }[];
};
export type Edge = { inFlight: number; queued: number; held: number };
export type Sample = {
  send: Lane; channels: Lane; topics: Lane; reader: Lane;
  readRates: { channels: number; reader: number };
  channelQueueFull: number;
  serverRejected: number;
  timed201: number;
  edges: [Edge, Edge];
  drain: { client: number; tagged: number; queued: number; held: number };
  hookConfirmed: boolean;
  vuCeiling: boolean;
  slotP50: number | null; slotP95: number | null;
  dbCpuPerSend: number | null;
};
export type Result = { cell: Cell; reasons: string[]; sample?: Sample; timing?: ReturnType<typeof histogramSummary> };
const admission = (status: number, error: string) => status === 503 && error === admissionCode;
export const admission503s = (lane: Lane) => lane.responses
  .reduce((sum, row) => sum + (admission(row.status, row.error) ? row.count : 0), 0);
export const shortfall = (s: Sample) => s.send.accepted !== s.send.offered || !!(s.send.dropped || s.channelQueueFull || admission503s(s.send));
export const edgeBacklog = (s: Sample) => s.edges.some(edge => edge.inFlight * 100 > s.send.accepted || edge.queued * 100 > s.send.accepted);
const count = (value: number) => Number.isSafeInteger(value) && value >= 0;

export function validity(cell: Cell, s: Sample): string[] {
  const reasons: string[] = [];
  const successful = (row: Lane['responses'][number], send: boolean) =>
    send ? row.status === 201 : row.status >= 200 && row.status < 300 && !row.error;
  for (const lane of [s.send, s.channels, s.topics, s.reader]) {
    const counted = lane.responses.reduce((sum, row) => sum + (successful(row, lane === s.send) ? row.count : 0), 0);
    if (![lane.offered, lane.attempted, lane.accepted, lane.dropped, lane.clientTimeouts].every(count) ||
        lane.responses.some(row => !count(row.count) || !Number.isInteger(row.status) || typeof row.error !== 'string') ||
        lane.responses.reduce((sum, row) => sum + row.count, 0) !== lane.attempted ||
        lane.accepted !== counted || lane.clientTimeouts > lane.attempted ||
        (lane.accepted > 0 && [lane.p50, lane.p95, lane.p99].some(p => p === null || !Number.isFinite(p) || p < 0))) {
      reasons.push('missing or contradictory k6 lane records');
    }
  }
  if (s.send.responses.some(row => row.status === 429 && row.error === 'send_rate_limited')) reasons.push('send_rate_limited');
  if (s.send.clientTimeouts || s.send.responses.some(row => row.status !== 201 && !admission(row.status, row.error)))
    reasons.push('send outcome other than 201 or an admission 503');
  for (const [name, lane, scheduled] of [
    ['channels', s.channels, s.readRates.channels], ['reader', s.reader, s.readRates.reader], ['topics', s.topics, null],
  ] as const) {
    const failed = lane.responses.reduce((n, row) => n + (row.status < 200 || row.status >= 300 ? row.count : 0), 0);
    if (failed * 1000 > lane.attempted) reasons.push(`${name}: non-2xx responses above 0.1%`);
    if (scheduled !== null && (!(scheduled > 0) || Math.abs(lane.attempted - scheduled) * 100 > scheduled * 2))
      reasons.push(`${name}: open read lane more than 2% off scheduled rate`);
    if (!lane.attempted || lane.responses.some(row => row.status >= 200 && row.status < 300 && row.error))
      reasons.push(`${name}: read evidence missing or contradictory`);
  }
  if (s.vuCeiling) reasons.push('k6 VU-ceiling warning');
  if (s.drain.client !== 0) reasons.push('k6 requests unfinished at drain end');
  if (cell.image === 'timed') {
    if (!s.hookConfirmed) reasons.push('server window arm or close unconfirmed');
    if (![s.channelQueueFull, s.serverRejected, s.timed201, ...s.edges.flatMap(Object.values)].every(count) ||
        s.channelQueueFull > s.serverRejected ||
        Math.abs(s.serverRejected - admission503s(s.send)) > s.edges.reduce((n, edge) => n + edge.inFlight, 0))
      reasons.push('missing or contradictory server admission records');
    if (s.send.accepted === 0 || s.timed201 * 100 < s.send.accepted * 99 || s.timed201 * 100 > s.send.accepted * 101)
      reasons.push('slot-timing coverage outside 0.99–1.01');
    if ([s.drain.tagged, s.drain.queued, s.drain.held].some(n => n !== 0)) reasons.push('server sends unfinished at drain end');
  }
  if (cell.rate === 'S1' && cell.arm === 'M') {
    if (s.send.dropped || s.channelQueueFull || admission503s(s.send)) reasons.push('M baseline saturated at S1');
    if (edgeBacklog(s)) reasons.push('M edge backlog above 1% at S1');
  }
  return [...new Set(reasons)];
}
