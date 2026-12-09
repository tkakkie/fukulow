import type { Attempt, Timing } from './browser-artifact.ts';
import { matrix, type Pair } from './browser-matrix.ts';
import { missingPairs, type PairState, type Visit } from './browser-pairs.ts';
import { arms, label, rehearsalCell } from './plan.ts';

const rank = (values: number[], quantile: number): number | null => values[Math.ceil(values.length * quantile) - 1] ?? null;
export function spread(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return { n: sorted.length, p50: rank(sorted, 0.5), p95: rank(sorted, 0.95),
    p25: rank(sorted, 0.25), p75: rank(sorted, 0.75), min: sorted[0] ?? null, max: sorted.at(-1) ?? null };
}

export function sumUnion(intervals: Array<[number, number]>) {
  if (!intervals.length) return { sum: null, union: null, overlap: null };
  let sum = 0;
  let union = 0;
  let end = -Infinity;
  for (const [start, stop] of [...intervals].sort(([a], [b]) => a - b)) {
    sum += stop - start;
    union += Math.max(0, stop - Math.max(start, end));
    end = Math.max(end, stop);
  }
  return { sum, union, overlap: sum - union };
}

const interval = (start: number | null | undefined, end: number | null | undefined): Array<[number, number]> =>
  start != null && end != null && end >= start ? [[start, end]] : [];
const duration = (start: number | null | undefined, end: number | null | undefined) => interval(start, end).map(([a, b]) => b - a)[0] ?? null;

function timing(read: Timing) {
  const h = read.hop;
  return {
    clientHeaders: duration(read.start, read.headers),
    clientBody: duration(read.headers, read.end),
    clientEnd: duration(read.start, read.end),
    browserQueue: read.browserQueue ?? null,
    proxyArrivalToDispatch: duration(h?.arrival, h?.dispatch),
    agentAssignment: duration(h?.dispatch, h?.assigned),
    tcp: duration(h?.assigned, h?.tcp),
    tls: duration(h?.tcp, h?.tls),
    headersAfterSocket: duration(h?.reused ? h.assigned : h?.tls ?? h?.tcp, h?.headersAt),
    firstData: duration(h?.headersAt, h?.firstData),
    upstreamBody: duration(h?.headersAt, h?.end),
    downstreamFinish: duration(h?.end, h?.finish),
    writeWait: h?.end == null ? null : h.writeWaits.reduce((sum, wait) => sum + wait.end - wait.start, 0),
    bytes: read.bytes,
  };
}

function attemptMetrics(attempt: Attempt) {
  const org = attempt.reads.filter(read => read.name !== 'account');
  const proxy = sumUnion(org.flatMap(({ hop }) => interval(hop?.dispatch, hop?.end)));
  const client = sumUnion(org.flatMap(read => interval(read.start, read.end)));
  const account = attempt.reads.find(read => read.name === 'account');
  const firstOrg = org.length ? Math.min(...org.map(read => read.start)) : null;
  const measures = org.map(timing);
  const sum = (measure: keyof ReturnType<typeof timing>) => measures.length && measures.every(item => item[measure] !== null)
    ? measures.reduce((total, item) => total + (item[measure] ?? 0), 0) : null;
  const assigned = org.length && org.every(read => read.hop?.assigned != null &&
    (read.hop.reused ? true : read.hop.tls != null || read.hop.tcp != null));
  const connection = assigned ? org.reduce((total, { hop }) =>
    total + (hop?.reused ? 0 : (hop?.tls ?? hop?.tcp ?? 0) - (hop?.assigned ?? 0)), 0) : null;
  const queues = sum('agentAssignment');
  const body = sum('upstreamBody');
  return {
    proxySum: proxy.sum,
    registeredProxySum: org.length && org.every(({ hop }) => hop?.registeredMs != null)
      ? org.reduce((total, { hop }) => total + (hop?.registeredMs ?? 0), 0) : null,
    proxyUnion: proxy.union, proxyOverlap: proxy.overlap,
    clientSum: client.sum, clientUnion: client.union, clientOverlap: client.overlap,
    clientHeadersSum: sum('clientHeaders'), clientBodySum: sum('clientBody'),
    accountLead: duration(account?.start, firstOrg),
    accountOverlaps: firstOrg !== null && account?.end != null ? Math.max(0, account.end - firstOrg) : null,
    browserQueue: sum('browserQueue'), queues, connection, body, writeWait: sum('writeWait'),
    residual: proxy.sum != null && queues != null && connection != null && body != null ? proxy.sum - queues - connection - body : null,
  };
}
type Metric = keyof ReturnType<typeof attemptMetrics>;
const metrics = Object.keys(attemptMetrics({ reads: [], failures: [], hops: [] })) as Metric[];
const stats = (visits: Visit[], field: Metric) => spread(visits.flatMap(visit => attemptMetrics(visit.result)[field] ?? []));
const valid = (visits: Visit[]) => visits.filter(visit => !visit.result.failures.length);

function cell(attempts: Visit[]) {
  const scored = attempts.filter(visit => !visit.warmup);
  const scoredValid = valid(scored);
  const reads = scoredValid.flatMap(visit => visit.result.reads);
  const scoredAttempts = scored.flatMap(visit => visit.result.reads);
  const count = (values: Array<string | null>) => Object.fromEntries([...new Set(values)].map(value =>
    [value ?? 'unavailable', values.filter(item => item === value).length]));
  return {
    valid: scoredValid.length, attempted: scored.length, warmupAttempted: attempts.length - scored.length,
    warmupValid: valid(attempts.filter(visit => visit.warmup)).length,
    failures: count(scored.flatMap(visit => visit.result.failures)),
    metrics: Object.fromEntries(metrics.map(key => [key, stats(scoredValid, key)])),
    order: count(scoredValid.map(visit => [...visit.result.reads].sort((a, b) => a.start - b.start).map(read => read.name).join(' → '))),
    encoding: count(scoredAttempts.map(read => read.encoding ?? (read.headers === null ? null : 'identity'))),
    protocol: count(scoredAttempts.map(read => read.protocol)),
    upstreamProtocol: count(scoredAttempts.map(read => read.hop?.upstreamProtocol ?? null)),
    assignment: count(scoredAttempts.map(read => read.hop?.reused == null ? null : read.hop.reused ? 'reused' : 'new')),
    stages: Object.fromEntries(['prime', 'capture', 'close', 'prepare', 'replay'].map(stage => {
      const hops = scored.flatMap(visit => visit.result.hops.filter(hop => hop.stage === stage));
      return [stage, {
        requests: hops.length, api: hops.filter(hop => hop.path.startsWith('/api/')).length,
        aborted: hops.filter(hop => hop.aborted).length, account: hops.filter(hop => hop.path === '/api/v1/me').length,
        sockets: count(hops.map(hop => hop.reused == null ? null : hop.reused ? 'reused' : 'new')),
      }];
    })),
    requests: Object.fromEntries([...new Set(scoredAttempts.map(read => read.name))].map(name => {
      const validReads = reads.filter(read => read.name === name);
      const attemptedReads = scoredAttempts.filter(read => read.name === name);
      const keys = Object.keys(timing({ name, headers: null, start: 0, end: null, bytes: null,
        encoding: null, status: null, shape: null, protocol: null })) as Array<keyof ReturnType<typeof timing>>;
      return [name, Object.fromEntries(keys.map(key => [key, {
        ...spread(validReads.flatMap(read => timing(read)[key] ?? [])),
        measured: attemptedReads.filter(read => timing(read)[key] !== null).length,
        unavailable: attemptedReads.filter(read => timing(read)[key] === null).length,
      }]))];
    })),
  };
}

const differences = [
  ['proxy', 'direct'], ['headers', 'proxy'], ['encoding', 'headers'], ['fresh-h2', 'encoding'],
  ['fresh-agent', 'encoding'], ['offsets', 'encoding'], ['matched', 'offsets'], ['script', 'matched'],
  ['prime-close', 'script'], ['prime-drain', 'prime-close'], ['opening-full', 'prime-close'],
  ['opening-full', 'matched'], ['channel-c-script', 'script'], ['paced', 'matched'],
  ['channel-c-full', 'opening-full'], ['root-u-full', 'opening-full'], ['root-c-full', 'channel-c-full'],
  ['late-full', 'opening-full'], ['late-matched', 'matched'], ['late-screenshots-off', 'opening-full'],
  ['late-full', 'late-screenshots-off'],
] as const;
const subtract = (a?: number | null, b?: number | null) => a == null || b == null ? null : a - b;

export function browserReport(schedule: Pair[], state: PairState, reason: string, phase?: string) {
  const activeRows = matrix.filter(row => !phase || row.phase === phase);
  const differencesByOrdinal = (next: string, reference: string, metric: Metric) => {
    function samples(id: string) {
      const warmups = matrix.find(row => row.id === id)?.warmups ?? 0;
      const attempts = valid(state.visits.filter(visit => visit.row === id && !visit.warmup));
      return new Map(attempts.map(visit => [`${visit.arm}:${visit.round - warmups}`, attemptMetrics(visit.result)[metric]]));
    }
    const n = samples(next);
    const r = samples(reference);
    const differencesFor = (arm: typeof arms[number]) => [...n].flatMap(([key, value]) =>
      key.startsWith(arm + ':') ? subtract(value, r.get(key)) ?? [] : []);
    return { A: spread(differencesFor('A')), Aprime: spread(differencesFor('Aprime')) };
  };
  const rows = activeRows.map(row => {
    const attempts = state.visits.filter(visit => visit.row === row.id);
    const cells = { A: cell(attempts.filter(visit => visit.arm === 'A')), Aprime: cell(attempts.filter(visit => visit.arm === 'Aprime')) };
    const scored = valid(attempts.filter(visit => !visit.warmup));
    const apByRound = new Map(scored.filter(visit => visit.arm === 'Aprime').map(visit => [visit.round, attemptMetrics(visit.result)]));
    const paired = scored.filter(visit => visit.arm === 'A' && apByRound.has(visit.round))
      .map(visit => ({ a: attemptMetrics(visit.result), ap: apByRound.get(visit.round) }));
    const delta = Object.fromEntries(metrics.map(key => [key, spread(paired.flatMap(pair => subtract(pair.ap?.[key], pair.a[key]) ?? []))]));
    const joins = attempts.filter(visit => !visit.warmup).flatMap(visit => {
      const detail = visit.result.detail as { capture?: { joins?: Array<{ coverage: string }> } } | undefined;
      return detail?.capture?.joins ?? [];
    });
    return { ...row, cells, paired: paired.length, delta, joinCoverage: {
      measured: joins.filter(join => join.coverage === 'measured').length,
      unavailable: joins.filter(join => join.coverage === 'unavailable').length,
      ambiguous: joins.filter(join => join.coverage === 'ambiguous').length,
    } };
  });
  const contrast = differences.flatMap(([next, reference]) => {
    const n = rows.find(row => row.id === next);
    const r = rows.find(row => row.id === reference);
    if (!n || !r) return [];
    const changes = Object.fromEntries(metrics.map(key => [key, {
      A: subtract(n.cells.A.metrics[key].p50, r.cells.A.metrics[key].p50),
      Aprime: subtract(n.cells.Aprime.metrics[key].p50, r.cells.Aprime.metrics[key].p50),
      pairedDelta: subtract(n.delta[key].p50, r.delta[key].p50),
    }]));
    return [{ next, reference, changes, ordinalPaired: {
      proxySum: differencesByOrdinal(next, reference, 'proxySum'),
      clientSum: differencesByOrdinal(next, reference, 'clientSum'),
    } }];
  });
  const bridge = contrast.find(row => row.next === 'opening-full' && row.reference === 'matched');
  const compareDrift = (next: string, reference: string) => {
    const n = rows.find(row => row.id === next);
    const r = rows.find(row => row.id === reference);
    const shift = contrast.find(row => row.next === next && row.reference === reference)?.changes.proxySum;
    if (!n || !r || !shift) return null;
    return { next, reference, shift,
      early: { A: r.cells.A.metrics.proxySum, Aprime: r.cells.Aprime.metrics.proxySum, paired: r.delta.proxySum },
      late: { A: n.cells.A.metrics.proxySum, Aprime: n.cells.Aprime.metrics.proxySum, paired: n.delta.proxySum },
      comparableToBridge: [...arms, 'pairedDelta' as const].filter(key => {
        const drift = shift[key];
        const driver = bridge?.changes.proxySum[key];
        return drift != null && driver != null && Math.abs(drift) >= Math.abs(driver) / 2;
      }),
    };
  };
  const historic = rows.flatMap(row => {
    if (row.kind !== 'browser' || row.mode !== 'full') return [];
    const saved = rehearsalCell(row.route, row.profile === 'throttled' ? 'paced' : 'fast');
    return [{ row: row.id, saved, savedGap: saved.aprime - saved.a,
      observed: { A: row.cells.A.metrics.registeredProxySum, Aprime: row.cells.Aprime.metrics.registeredProxySum, paired: row.delta.registeredProxySum } }];
  });
  return {
    label, phase: phase ?? 'all', reason, rows, contrast, historic, bridge,
    drift: [compareDrift('late-full', 'opening-full'), compareDrift('late-matched', 'matched')].filter(entry => entry !== null),
    pairs: state.pairs.filter(pair => activeRows.some(row => row.id === pair.row)),
    missing: missingPairs(schedule.filter(pair => activeRows.includes(pair.row)), state.pairs, reason),
    unmeasured: ['Caddy → app connection, first/last byte and pool history', 'real-app JSON parse completion'],
  };
}

type Report = ReturnType<typeof browserReport>;
const ms = (n: number | null) => n === null ? 'unmeasured' : n.toFixed(2);
const formatted = (s: ReturnType<typeof spread>) => `${ms(s.p50)} [${ms(s.p25)}, ${ms(s.p75)}], p95 ${ms(s.p95)} (N=${s.n})`;
export function browserMarkdown(data: Report) {
  return [
    `# #1367 browser path — ${label}`, '',
    `Phase ${data.phase}. Status ${data.reason}. ${data.missing.length} incomplete or unstarted pairs.`, '',
    'Times are in ms. Brackets show p25–p75. p95 is descriptive. Paired differences are A′ minus A within the same round.',
    'Proxy sum and union run from dispatch through upstream body end for initial Organization reads. Client intervals run from issue through body end. Account /me, revalidations and rereads are excluded.', '',
    '| Row / arm | Valid / attempted | Proxy sum | Proxy union | Client sum | Client union |',
    '| --- | ---: | --- | --- | --- | --- |',
    ...data.rows.flatMap(row => [...arms.map(arm => {
      const c = row.cells[arm];
      return `| ${row.id} / ${arm} | ${c.valid}/${c.attempted} | ${formatted(c.metrics.proxySum)} | ${formatted(c.metrics.proxyUnion)} | ${formatted(c.metrics.clientSum)} | ${formatted(c.metrics.clientUnion)} |`;
    }), `| ${row.id} / paired A′−A | ${row.paired} | ${formatted(row.delta.proxySum)} | ${formatted(row.delta.proxyUnion)} | ${formatted(row.delta.clientSum)} | ${formatted(row.delta.clientUnion)} |`]), '',
    '## Treatment contrasts', '',
    'Changes are differences between cell medians. The paired column uses the change in median within-round A′−A. JSON also gives within-arm differences at matched scored ordinals with both attempts valid. Proxy/direct includes transport and client-path changes. Full/script includes app boot, natural scheduling, legacy probes and A11 carryover.', '',
    '| Treatment minus reference | Proxy sum Δ A / A′ / paired | Client headers sum Δ A / A′ / paired | Client through-body sum Δ A / A′ / paired |',
    '| --- | --- | --- | --- |',
    ...data.contrast.map(({ next, reference, changes }) => {
      const triple = (field: Metric) => [changes[field].A, changes[field].Aprime, changes[field].pairedDelta].map(ms).join(' / ');
      return `| ${next} − ${reference} | ${triple('proxySum')} | ${triple('clientHeadersSum')} | ${triple('clientSum')} |`;
    }), '',
    '## Browser bridge and anchors', '',
    'The saved-gap comparison uses the original rev-5 proxy timer. The phase breakdown uses the opt-in monotonic stamps.', '',
    ...data.historic.map(({ row, savedGap, observed }) =>
      `- ${row}. Saved gap ${ms(savedGap)}. This run A ${formatted(observed.A)}, A′ ${formatted(observed.Aprime)}, paired gap ${formatted(observed.paired)}.`),
    ...data.drift.map(({ next, reference, shift, early, late, comparableToBridge }) =>
      `- ${next} − ${reference}. A ${ms(shift.A)}, A′ ${ms(shift.Aprime)}, paired ${ms(shift.pairedDelta)}. Early/late p25–p75 and N are in the table. Comparable shifts (at least half the bridge contrast): ${comparableToBridge.join(', ') || 'none observed'}.` +
      ` Early paired ${formatted(early.paired)}. Late paired ${formatted(late.paired)}.`),
    ...(data.bridge ? ['',
      'Bridge changes A / A′ / paired (ms): ' +
        (['browserQueue', 'queues', 'connection', 'body', 'writeWait', 'residual'] as const).map(key =>
          `${key} ${[data.bridge?.changes[key].A, data.bridge?.changes[key].Aprime, data.bridge?.changes[key].pairedDelta].map(n => ms(n ?? null)).join(' / ')}`).join(', ') + '.',
      'Browser queue includes renderer fetch scheduling through request start and may contain browser-side connect work.',
      'Residual is the per-attempt upstream sum after Agent assignment wait, observed new-connection time and upstream body interval. Compare the bridge to the saved gap, route/profile rows and anchor spread before considering historical attribution. Missing phases or shifts comparable to the driver contrast leave historical attribution open. CPU and event-loop delay are correlations.'] : []), '',
    'Per-request phase coverage, medians, bytes, encoding, protocol, assignments, order and overlap are in the JSON. Raw records include timing joins, invalid attempts, preparation and warm socket state.',
    ...data.unmeasured.map(name => `- ${name} — unmeasured.`), '',
  ].join('\n');
}
