type Counts = { queued: number; held: number; tagged: number; active: number };
type Bar = { counts: number[]; total_ns: number };
export type Histograms = { histograms: Record<string, Bar>; limits_ns: number[]; edge: Counts; slot_ends: number;
  timed_201: number; admission_rejected: number; channel_queue_full: number; max_queued: number };
const count = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
const names = [
  'pre_admission', 'reject_dm_topics_scoped', 'admission_wait', 'slot_hold', 'begin', 'require_visible',
  'history_validate', 'idempotency_lookup', 'search_terms', 'authorize', 'parent_before_lock', 'lock',
  'parent_after_lock', 'allocate', 'topic_join', 'insert', 'search_index', 'mentions', 'topic_record', 'commit',
  'residual', 'rollback', 'preparation_wait',
];

function counts(value: Counts) {
  if (!value || ![value.queued, value.held, value.tagged, value.active].every(count)) throw new Error('Server gauge record missing');
  return value;
}

export function timing(url: string, signal: AbortSignal) {
  async function get<T>(path: string, cap: number, input?: unknown): Promise<T> {
    const response = await fetch(url + path, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(cap)]),
      ...(input !== undefined ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) } : {}),
    });
    if (!response.ok) throw new Error(`Timing hook ${path} returned ${response.status}`);
    return await response.json() as T;
  }
  return {
    edge: async () => counts(await get<Counts>('/edge', 1000)),
    async arm(start: number, end: number) {
      const reply = await get<{ armed: boolean; start_ms: number; end_ms: number }>('/arm', 3000, { start_ms: start, end_ms: end });
      if (!reply.armed || reply.start_ms !== start || reply.end_ms !== end) throw new Error('Server window arm unconfirmed');
      return reply;
    },
    async boundary(stage: 'start' | 'end' | 'drain') {
      const reply = await get<{ stage: number; edge: Counts; target_ns: number; read_ns: number }>('/' + stage, 75_000);
      if (reply.stage !== ['start', 'end', 'drain'].indexOf(stage) ||
          ![reply.target_ns, reply.read_ns].every(count) || reply.read_ns < reply.target_ns)
        throw new Error('Server window boundary unconfirmed');
      counts(reply.edge);
      return reply;
    },
    async snapshot() {
      const row = await get<Histograms>('/snapshot', 3000);
      counts(row.edge);
      if (![row.slot_ends, row.timed_201, row.admission_rejected, row.channel_queue_full, row.max_queued].every(count) ||
          !Array.isArray(row.limits_ns) || row.limits_ns.length !== 1024 ||
          row.limits_ns.some((n, i) => !count(n) || (i > 0 && n <= row.limits_ns[i - 1])) ||
          names.some(name => {
            const bar = row.histograms?.[name];
            return !bar || !count(bar.total_ns) || bar.counts?.length !== 1025 || !bar.counts.every(count);
          }) || row.timed_201 > row.histograms.slot_hold.counts.reduce((n, value) => n + value, 0))
        throw new Error('Server histogram record missing or contradictory');
      return row;
    },
  };
}

export function histogramSummary(row: Histograms) {
  return Object.fromEntries(names.map(name => {
    const bar = row.histograms[name], n = bar.counts.reduce((sum, value) => sum + value, 0);
    const rank = (fraction: number) => {
      if (!n) return null;
      const wanted = Math.ceil(n * fraction);
      let total = 0;
      for (const [i, value] of bar.counts.entries()) {
        total += value;
        if (total >= wanted) return row.limits_ns[i] === undefined ? null : row.limits_ns[i] / 1e6;
      }
      return null;
    };
    return [name, { count: n, meanMs: n ? bar.total_ns / n / 1e6 : null, p50: rank(0.50), p95: rank(0.95), p99: rank(0.99) }];
  }));
}
