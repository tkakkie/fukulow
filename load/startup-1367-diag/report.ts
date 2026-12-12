import assert from 'node:assert/strict';
import { c7Bound, contention, distribution, setTimes, transfer, ttfb } from './aggregate.ts';
import type { Attribution } from './db.ts';
import { endpoints, label, plan, rehearsalCell, routes } from './plan.ts';
import type { RequestSample, Sample } from './replay.ts';
import { timelineSavings } from './statements.ts';

const present = (values: Array<number | null | undefined>) =>
  distribution(values.filter((value): value is number => value != null));
export const fmt = (value: number | undefined | null) => value == null ? '—' : value.toFixed(3);
const metric = (value: ReturnType<typeof distribution>) => value === null ? '—' : `${fmt(value.p50)} / ${fmt(value.p95)}`;
export const table = (headers: string[], rows: Array<Array<string | number>>) => [
  `| ${headers.join(' | ')} |`,
  `| ${headers.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.join(' | ')} |`),
].join('\n');

const bases = ['retained', 'upper'] as const;
const basisLabel = { retained: 'guarantee-preserving', upper: 'theoretical upper bound' } as const;

export function report(samples: Sample[], db: Attribution[]) {
  const scored = samples.filter((row) => !row.warmup);
  const select = (row: Omit<Sample, 'round' | 'warmup' | 'requests'>) =>
    scored.filter((sample) => sample.arm === row.arm && sample.route === row.route &&
      sample.target === row.target && sample.mode === row.mode && sample.drain === row.drain);
  const request = (sample: Sample, endpoint: RequestSample['endpoint']) => {
    const result = sample.requests.find((row) => row.endpoint === endpoint);
    assert.ok(result);
    return result;
  };
  function pairs(first: Sample[], second: Sample[]) {
    const baseline = new Map(second.map((row) => [row.round, row]));
    return first.flatMap((row) => {
      const match = baseline.get(row.round);
      return match ? [[row, match] as const] : [];
    });
  }
  const cases = [...plan('fast'), ...plan('paced')];
  const timings = cases.map((row) => {
    const series = select(row);
    const sets = series.map((sample) => setTimes(sample.requests));
    return {
      ...row,
      n: series.length,
      requests: (row.mode === 'serial' || row.mode === 'parallel' ? endpoints(row.arm) : [row.mode]).map((endpoint) => {
        const rows = series.map((sample) => request(sample, endpoint));
        return {
          endpoint, ttfbMs: distribution(rows.map(ttfb)), lastByteMs: distribution(rows.map((r) => r.end - r.start)),
          bytes: distribution(rows.map((r) => r.bytes)), upstreamMs: present(rows.map((r) => r.proxy?.upstreamMs)),
        };
      }),
      sumMs: distribution(sets.map((set) => set.sumMs)),
      unionMs: distribution(sets.map((set) => set.unionMs)),
      headersSumMs: distribution(sets.map((set) => set.headersSumMs)),
      headersUnionMs: distribution(sets.map((set) => set.headersUnionMs)),
      upstreamSumMs: present(sets.map((set) => set.upstreamSumMs)),
    };
  });
  const contentionRows = cases.filter((row) => row.mode === 'parallel').map((row) => {
    const parallel = select(row);
    return {
      ...row,
      requests: endpoints(row.arm).map((endpoint) => ({
        endpoint,
        deltaMs: distribution(pairs(parallel, select({ ...row, mode: endpoint }))
          .map(([p, i]) => contention(request(p, endpoint), request(i, endpoint)))),
      })),
      serialToParallel: row.drain === 'fast' ? (() => {
        const deltas = pairs(parallel, select({ ...row, mode: 'serial' })).map(([p, s]) => {
          const after = setTimes(p.requests);
          const before = setTimes(s.requests);
          return {
            sumMs: after.sumMs - before.sumMs, unionMs: after.unionMs - before.unionMs,
            headersSumMs: after.headersSumMs - before.headersSumMs, headersUnionMs: after.headersUnionMs - before.headersUnionMs,
            upstreamSumMs: after.upstreamSumMs === null || before.upstreamSumMs === null
              ? null : after.upstreamSumMs - before.upstreamSumMs,
          };
        });
        return {
          sumMs: distribution(deltas.map((d) => d.sumMs)), unionMs: distribution(deltas.map((d) => d.unionMs)),
          headersSumMs: distribution(deltas.map((d) => d.headersSumMs)),
          headersUnionMs: distribution(deltas.map((d) => d.headersUnionMs)),
          upstreamSumMs: present(deltas.map((d) => d.upstreamSumMs)),
        };
      })() : null,
    };
  });
  const transfers = plan('paced').flatMap((row) =>
    (row.mode === 'parallel' ? endpoints(row.arm) : [row.mode as RequestSample['endpoint']]).map((endpoint) => {
      const matched = pairs(select(row), select({ ...row, drain: 'fast' }));
      const deltas = matched.map(([paced, fast]) => transfer(request(paced, endpoint), request(fast, endpoint)));
      const pacedBodyMs = matched.map(([sample]) => {
        const r = request(sample, endpoint);
        return r.end - r.headers;
      });
      return {
        ...row, endpoint,
        headersDeltaMs: distribution(deltas.map((d) => d.headersDeltaMs)),
        bodyDeltaMs: distribution(deltas.map((d) => d.bodyDeltaMs)),
        endDeltaMs: distribution(deltas.map((d) => d.endDeltaMs)),
        upstreamDeltaMs: present(deltas.map((d) => d.upstreamDeltaMs)),
        bytesDelta: distribution(deltas.map((d) => d.bytesDelta)),
        pacedBodyMs: distribution(pacedBodyMs),
      };
    }));

  const attribution = db.map((batch) => {
    const { arm, route, endpoint } = batch;
    const isolated = select({ arm, route, target: 'direct', mode: endpoint, drain: 'fast' });
    const directMean = distribution(isolated.map((row) => ttfb(request(row, endpoint))))?.mean;
    return {
      ...batch, directMeanTtfbMs: directMean ?? null,
      residualMs: directMean === undefined ? null : directMean - batch.execMsPerRequest,
    };
  });
  const estimates = routes.flatMap((route) => (['fast', 'paced'] as const).flatMap((drain) => bases.map((basis) => {
    const batch = attribution.find((row) => row.arm === 'Aprime' && row.route === route && row.endpoint === 'T');
    const savings = batch ? timelineSavings(batch.rows, batch.samples, route) : null;
    const savingMs = savings?.[basis === 'retained' ? 'retainedMs' : 'upperBoundMs'] ?? null;
    const upstreamSets = (arm: Sample['arm']) =>
      select({ arm, route, target: 'caddy', mode: 'parallel', drain }).flatMap((row) => {
        const sum = setTimes(row.requests).upstreamSumMs;
        return sum === null ? [] : [{ row, sum }];
      });
    const replayA = upstreamSets('A');
    const replayPrime = upstreamSets('Aprime');
    const a = distribution(replayA.map(({ sum }) => sum))?.p50 ?? null;
    const aprime = distribution(replayPrime.map(({ sum }) => sum))?.p50 ?? null;
    const adjusted = present(replayPrime.map(({ row, sum }) => {
      const t = request(row, 'T').proxy?.upstreamMs;
      return t == null || savingMs === null ? null : sum - Math.min(t, savingMs);
    }));
    const replayEstimated = adjusted?.p50 ?? null;
    const baselineRounds = new Set(replayA.map(({ row }) => row.round));
    const pairedN = replayPrime.filter(({ row }) => baselineRounds.has(row.round)).length;
    const baseline = rehearsalCell(route, drain);
    const historicalBound = c7Bound(baseline.a);
    const historicalEstimated = savingMs === null ? null : Math.max(0, baseline.aprime - savingMs);
    const directT = { arm: 'Aprime', route, drain, target: 'direct' } as const;
    const tP50 = (mode: 'parallel' | 'T') =>
      distribution(select({ ...directT, mode }).map((row) => ttfb(request(row, 'T'))))?.p50 ?? null;
    const replayBound = a === null ? null : c7Bound(a);
    return {
      route, drain, basis, savings, savingMs, isolatedTtfbMs: tP50('T'), parallelTtfbMs: tP50('parallel'),
      replay: { a, aprime, bound: replayBound, estimated: replayEstimated,
        pairedN, aN: replayA.length, aprimeN: replayPrime.length, estimatedN: adjusted?.n ?? 0,
        gap: replayEstimated === null || replayBound === null ? null : replayEstimated - replayBound },
      rehearsal: { ...baseline, bound: historicalBound, estimated: historicalEstimated,
        gap: historicalEstimated === null ? null : historicalEstimated - historicalBound },
    };
  })));

  return { timings, contention: contentionRows, transfers, attribution, estimates };
}

export function markdown(data: ReturnType<typeof report>) {
  const { timings, contention: contentionRows, transfers, attribution, estimates } = data;
  return [
    '## Timing by request',
    'All timing and byte distributions are p50 / p95. Caddy rows travel through the revision-5 capture proxy first.',
    table(['Arm', 'Route', 'Target', 'Drain', 'Set', 'Request', 'N', 'TTFB ms', 'Last byte ms', 'Body bytes', 'Proxy upstream ms'],
      timings.filter((row) => row.n).flatMap((row) => row.requests.map((r) => [
        row.arm, row.route, row.target, row.drain, row.mode, r.endpoint, row.n,
        metric(r.ttfbMs), metric(r.lastByteMs), metric(r.bytes), metric(r.upstreamMs),
      ]))),
    '## Timing by set',
    table(['Arm', 'Route', 'Target', 'Drain', 'Set', 'N', 'Last-byte sum ms', 'Last-byte union ms',
      'Header sum ms', 'Header union ms', 'Proxy upstream sum ms'],
    timings.filter((r) => r.n).map((r) => [
      r.arm, r.route, r.target, r.drain, r.mode, r.n, metric(r.sumMs), metric(r.unionMs),
      metric(r.headersSumMs), metric(r.headersUnionMs), metric(r.upstreamSumMs),
    ])),
    '## Contention',
    table(['Arm', 'Route', 'Target', 'Drain', 'Request', 'N', 'Parallel − isolated TTFB ms'],
      contentionRows.flatMap((r) => r.requests.flatMap((s) => s.deltaMs
        ? [[r.arm, r.route, r.target, r.drain, s.endpoint, s.deltaMs.n, metric(s.deltaMs)]] : []))),
    table(['Arm', 'Route', 'Target', 'N', 'Parallel − serial last-byte sum ms', 'Parallel − serial last-byte union ms',
      'Parallel − serial header sum ms', 'Parallel − serial header union ms', 'Parallel − serial upstream sum ms'],
    contentionRows.flatMap((r) => {
      const s = r.serialToParallel;
      return s?.sumMs ? [[r.arm, r.route, r.target, s.sumMs.n, metric(s.sumMs), metric(s.unionMs), metric(s.headersSumMs),
        metric(s.headersUnionMs), metric(s.upstreamSumMs)]] : [];
    })),
    '## Transfer',
    table(['Arm', 'Route', 'Target', 'Set', 'Request', 'N', 'Paced body ms', 'Paced − fast TTFB ms',
      'Paced − fast body ms', 'Paced − fast last byte ms', 'Paced − fast upstream ms', 'Paced − fast bytes'],
    transfers.flatMap((r) => r.pacedBodyMs
      ? [[r.arm, r.route, r.target, r.mode, r.endpoint, r.pacedBodyMs.n, metric(r.pacedBodyMs),
        metric(r.headersDeltaMs), metric(r.bodyDeltaMs), metric(r.endDeltaMs), metric(r.upstreamDeltaMs), metric(r.bytesDelta)]]
      : [])),
    '## Database attribution',
    'The residual is an inference. It subtracts the isolated DB batch mean executor time from the uninstrumented direct-port mean TTFB.',
    table(['Arm', 'Route', 'Request', 'Samples', 'Statements / req', 'DB exec ms / req', 'BEGIN / COMMIT / ROLLBACK per req',
      'DB commit / rollback delta', 'Idle commit / rollback delta', 'Direct mean TTFB ms', 'Residual ms'],
    attribution.map((r) => [r.arm, r.route, r.endpoint, r.samples, fmt(r.callsPerRequest), fmt(r.execMsPerRequest),
      Object.values(r.explicitTransactionsPerRequest).map(fmt).join(' / '),
      `${r.databaseTransactions.observed.commits} / ${r.databaseTransactions.observed.rollbacks}`,
      `${r.databaseTransactions.idle.commits} / ${r.databaseTransactions.idle.rollbacks}`, fmt(r.directMeanTtfbMs), fmt(r.residualMs)])),
    table(['Arm', 'Route', 'Request', 'Category', 'Calls / req', 'DB exec ms / req', 'Rows / req', 'Shared I/O ms / req'],
      attribution.flatMap((r) => r.totals.filter((c) => c.callsPerRequest).map((c) => [
        r.arm, r.route, r.endpoint, c.category, fmt(c.callsPerRequest), fmt(c.execMsPerRequest),
        fmt(c.rowsPerRequest), fmt(c.sharedIoMsPerRequest),
      ]))),
    '## Counterfactual estimate',
    `**${label}.** Two bases, never to be read as one. **Guarantee-preserving** removes only T’s initial Session resolution and one read-only setup/rollback envelope each for that resolution and the separate page snapshot. It keeps the pre-barrier visibility check, the snapshot Session recheck, page visibility, the watermark barrier and snapshot consistency. **Theoretical upper bound** also removes the Channel route’s pre-barrier visibility check. Today’s authorization order needs that check, so this bound is not an achievable saving without a separate authorization design. Root candidate selection stays in both. A missing statement-count match leaves the estimate blank.`,
    'Paired replay N counts rounds with complete upstream timing in both arms. Each replay median uses all available samples for its column.',
    table(['Route', 'Drain', 'Basis', 'Paired replay N', 'Replay N (A / A′ / estimate)', 'T isolated / parallel TTFB p50 ms', 'Session SQL ms', 'Pre-barrier SQL ms',
      'Visibility saved ms', 'Auth tx / page tx ms', 'Estimated saving ms', 'Replay A / A′ ms', 'Replay bound ms',
      'Estimated replay / gap ms', 'Rehearsal A / A′ ms', 'Rehearsal bound ms', 'Estimated rehearsal / gap ms'],
    estimates.map((r) => [
      r.route, r.drain, basisLabel[r.basis], r.replay.pairedN, `${r.replay.aN} / ${r.replay.aprimeN} / ${r.replay.estimatedN}`,
      `${fmt(r.isolatedTtfbMs)} / ${fmt(r.parallelTtfbMs)}`,
      fmt(r.savings?.sessionMs), fmt(r.savings?.preBarrierMs),
      // The guarantee-preserving basis keeps the visibility check, so it saves none of it.
      fmt(r.basis === 'upper' ? r.savings?.extraVisibilityMs : r.savings && 0),
      `${fmt(r.savings?.authTransactionMs)} / ${fmt(r.savings?.separatePageTransactionMs)}`,
      fmt(r.savingMs), `${fmt(r.replay.a)} / ${fmt(r.replay.aprime)}`, fmt(r.replay.bound),
      `${fmt(r.replay.estimated)} / ${fmt(r.replay.gap)}`, `${fmt(r.rehearsal.a)} / ${fmt(r.rehearsal.aprime)}`,
      fmt(r.rehearsal.bound), `${fmt(r.rehearsal.estimated)} / ${fmt(r.rehearsal.gap)}`,
    ])),
  ].join('\n\n');
}
