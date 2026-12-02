// #530: attribute the burst's client-visible 1011 Closes to watermark admission rejections using the server's
// cumulative aggregates (server/src/observability.rs `metrics` + `admission_rejected`, every 60 s). A Close
// frame alone cannot tell admission from other 1011 paths, so attribution is refused unless a complete
// aggregate brackets the burst on each side and the counts reconcile. Only allowlisted counters leave here.

export const watermarkKinds = ['watermark_channel', 'watermark_global'] as const;
const closeFields = ['close_1001', 'close_1011', 'close_4001', 'close_4003', 'close_4008', 'close_4029', 'close_other',
  'peer_or_transport_end'] as const;
const kindPattern = /^[a-z_]{1,64}$/;

export type Aggregate = { at: number; activeWebsockets: number; admissionTotal: number;
  closes: Record<(typeof closeFields)[number], number>; admissions: Record<string, number> };
export type AggregateParse = { aggregates: Aggregate[]; reasons: string[] };

const count = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : NaN;

/** Aggregates in log order. `admission_rejected` rows belong to the `metrics` row that precedes them. */
export function parseAggregates(log: string): AggregateParse {
  const aggregates: Aggregate[] = [];
  const reasons: string[] = [];
  for (const line of log.split('\n')) {
    if (!line.includes('"metrics"') && !line.includes('"admission_rejected"')) continue;
    let row: { timestamp?: string; target?: string; fields?: Record<string, unknown> };
    try { row = JSON.parse(line); } catch { reasons.push('unparseable aggregate line'); continue; }
    const event = row.fields?.event;
    if (row.target !== 'fukulow' || (event !== 'metrics' && event !== 'admission_rejected')) continue;
    const at = Date.parse(row.timestamp ?? '');
    if (!Number.isFinite(at)) { reasons.push('aggregate without timestamp'); continue; }
    const fields = row.fields!;
    if (event === 'metrics') {
      const closes = Object.fromEntries(closeFields.map(field => [field, count(fields[field])])) as Aggregate['closes'];
      const values = [count(fields.active_websockets), count(fields.admission_rejections), ...Object.values(closes)];
      if (values.some(Number.isNaN)) { reasons.push('invalid metrics fields'); continue; }
      aggregates.push({ at, activeWebsockets: values[0], admissionTotal: values[1], closes, admissions: {} });
      continue;
    }
    const last = aggregates.at(-1);
    const kind = fields.kind, value = count(fields.count);
    if (!last) { reasons.push('admission_rejected before any metrics aggregate'); continue; }
    if (typeof kind !== 'string' || !kindPattern.test(kind) || Number.isNaN(value)) { reasons.push('invalid admission_rejected fields'); continue; }
    if (kind in last.admissions) { reasons.push('duplicate admission kind in one aggregate'); continue; }
    last.admissions[kind] = value;
  }
  return { aggregates, reasons: [...new Set(reasons)] };
}

/** Times on the generator clock; the generator and app share one kernel clock (same Docker VM or Linux host). */
export type BurstWindow = { barrierAt: number; burstStartAt: number; settledAt: number };
export type ClientCounts = { client1011: number; incomplete: number };
export type Attribution = {
  attributed: boolean; reasons: string[];
  bracket: { beforeAt: number; afterAt: number } | null;
  /** Server deltas across the bracket; reported even when attribution is refused, never as rejections. */
  serverDeltas: { closes: Record<string, number>; admissions: Record<string, number> } | null;
  channelRejections: number | null; globalRejections: number | null;
  /** Client 1011 Closes not explained by watermark admission rejections. */
  unattributed1011: number | null;
};

// Only kinds present are emitted; an absent kind is 0 for that aggregate.
const admissionsOf = (aggregate: Aggregate, kinds: Iterable<string>) => Object.fromEntries([...kinds].map(kind => [kind, aggregate.admissions[kind] ?? 0]));

export function attribute(parsed: AggregateParse, window: BurstWindow, client: ClientCounts): Attribution {
  const reasons = [...parsed.reasons];
  const refused = (bracket: Attribution['bracket'] = null, serverDeltas: Attribution['serverDeltas'] = null): Attribution =>
    ({ attributed: false, reasons: [...new Set(reasons)], bracket, serverDeltas, channelRejections: null, globalRejections: null, unattributed1011: null });
  if (!(window.barrierAt <= window.burstStartAt && window.burstStartAt <= window.settledAt)) reasons.push('invalid burst window');
  // Before the barrier, sockets were still being opened; after it, nothing subscribes until the burst.
  const before = parsed.aggregates.findLast(a => a.at >= window.barrierAt && a.at < window.burstStartAt);
  const after = parsed.aggregates.find(a => a.at >= window.settledAt);
  if (!before) reasons.push('no server aggregate between the barrier and the burst');
  if (!after) reasons.push('no server aggregate after the outcomes settled');
  if (!before || !after) return refused();
  const bracket = { beforeAt: before.at, afterAt: after.at };
  for (const aggregate of [before, after]) {
    // The total and each kind are separate loads: a mismatch means admissions changed while it was emitted.
    if (Object.values(aggregate.admissions).reduce((sum, n) => sum + n, 0) !== aggregate.admissionTotal) reasons.push('torn bracketing aggregate');
  }
  const kinds = new Set([...Object.keys(before.admissions), ...Object.keys(after.admissions), ...watermarkKinds]);
  const admissionsBefore = admissionsOf(before, kinds), admissionsAfter = admissionsOf(after, kinds);
  const admissions = Object.fromEntries([...kinds].map(kind => [kind, admissionsAfter[kind] - admissionsBefore[kind]]));
  const closes = Object.fromEntries(closeFields.map(field => [field, after.closes[field] - before.closes[field]]));
  if ([...Object.values(admissions), ...Object.values(closes)].some(delta => delta < 0)) reasons.push('server counter decreased (restart or log loss)');
  const serverDeltas = { closes, admissions };
  if (client.incomplete > 0) reasons.push('incomplete sockets: their outcomes may land in the server counts unseen');
  const channel = admissions.watermark_channel, global = admissions.watermark_global;
  if (closes.close_1011 !== client.client1011) reasons.push('server 1011 Closes differ from client-visible 1011 Closes');
  if (channel + global > client.client1011) reasons.push('more watermark rejections than client 1011 Closes');
  if (reasons.length) return refused(bracket, serverDeltas);
  return { attributed: true, reasons: [], bracket, serverDeltas, channelRejections: channel, globalRejections: global,
    unattributed1011: client.client1011 - channel - global };
}
