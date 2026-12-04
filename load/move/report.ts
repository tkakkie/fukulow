import { diagnosticScope, type appEvidence, type k6CeilingWarnings, type steadyChannelListTimings,
  type steadyRequestRates } from './diagnostic-evidence.ts';
import type { admissionEvidence } from './diagnostic-admission.ts';
import type { DiagnosticSummary } from './diagnostic-integrity.ts';
import type { ReadLanes } from './diagnostic-mode.ts';
import { diagnosticLaneLabels, type DiagnosticCheck, type reconcileDiagnostic } from './diagnostic-reconcile.ts';
import type { SteadyCpu } from './diagnostic.ts';
import { judge, type Result } from './judge.ts';
import { moveLimits, stepId, thresholds, type Plan, type Step } from './plan.ts';

export function render(p: Plan, results: Result[], complete: boolean) {
  const verdict = judge(p, results, complete);
  const rows = verdict.rows.map(row => `| ${row.part} | ${row.size} | ${row.rounds.map(r => r.status).join(' / ')} | ${row.status} |`);
  const reasons = verdict.rows.flatMap(row => row.rounds.flatMap(round => round.reasons.map(reason =>
    `- ${row.part}, ${row.size} Messages, round ${round.round} – ${reason}`)));
  const wal = results.filter(r => r.part === 'F').flatMap(row => {
    const m = row.attempts.at(-1)?.measurement;
    const lane = row.arm === 'move' ? m?.lanes.move : m?.lanes.create;
    if (!m?.wal || !lane || lane.accepted <= 0) return [];
    const perOperation = m.wal.lsnBytes / lane.accepted;
    return [`- ${stepId(row)} · ${perOperation.toFixed(2)} WAL bytes per operation · ${(perOperation / (row.arm === 'move' ? row.size : 1)).toFixed(2)} per Message · relation bytes delta ${m.wal.relationBytesDelta} · Message row delta ${m.wal.messagesDelta}`];
  });
  return {
    verdict,
    markdown: [
      '# Move to topic measurement', '',
      p.rehearsal ? `**REHEARSAL. Never evidence.** One ${p.seconds} s cell at the recorded fixture size; every gate is NOT EVALUATED.`
        : p.smoke ? 'Smoke is a functional check. Every performance result is NOT EVALUATED.' : 'Mac-relative measurement using one release image across both arms.',
      '', `Overall **${verdict.overall}**. Functional checks **${verdict.functional}**.`,
      '', `1,000-Message limit · **${verdict.limit.status}**${verdict.limit.size ? ` (${verdict.limit.size} Messages)` : ''}.`,
      '', '| Part | Chain size | Rounds | Result |', '| --- | ---: | --- | --- |', ...rows, '',
      ...(!p.smoke ? [
        `- Part B requires ≥${thresholds.accepted * 100}% send acceptance in each arm in every round. For 100 Messages, send p95 must be ≤${thresholds.latencyPercent}% of the no-Move p95. For 1,000 Messages, send p99 must be ≤ no-Move p99 + min(same-round Part A 1,000-Message Move p95, ${moveLimits[1000]} ms).`,
        `- Part D requires ≥${thresholds.accepted * 100}% Channel-list acceptance in each arm in every round. Move-arm Channel-list p95 must be ≤${thresholds.latencyPercent}% of the no-Move p95, and Topic-list 50-item p95 ≤${thresholds.pageP95} ms.`,
        `- Part C requires ≥${thresholds.accepted * 100}% send acceptance in each arm in every round. Move-arm send p95 and p99 must each be ≤${thresholds.latencyPercent}% of the corresponding no-Move latency.`,
        '',
      ] : []),
      ...(reasons.length ? ['## Round details', '', ...reasons, ''] : []),
      ...(wal.length ? ['## WAL and storage', '', ...wal, ''] : []),
      'See [run identity](metadata.json) and [round measurements](results.json).',
      '',
      'DM acceptance (including the ≤10% non-DM regression limit), #515 acceptance and the #137 timeline budget remain independently binding. Absolute production-like budgets follow #431.',
    ].join('\n') + '\n',
  };
}

type DiagnosticReconciliation = ReturnType<typeof reconcileDiagnostic>;
type ArmDiagnostics = Pick<DiagnosticReconciliation, 'sendTimeout' | 'utilisation'> & {
  requestOutcomes?: Pick<DiagnosticReconciliation['requestOutcomes'], 'counts'>;
  committedMessages?: { at: number; count: number; channel?: string } | null;
  admission?: ReturnType<typeof admissionEvidence>;
  servedListLatencyMs?: Partial<Record<'channels' | 'reader', { p50: number; p95: number }>>;
  steadyCpu?: SteadyCpu;
  steadyRates?: ReturnType<typeof steadyRequestRates> | null;
  steadyChannelList?: ReturnType<typeof steadyChannelListTimings> | null;
  k6CeilingWarnings?: ReturnType<typeof k6CeilingWarnings>;
  postgres?: { tableSnapshots: number; logAutovacuumMinDurationMs: number | null; activitySamples: number;
    sampleSeconds: number; countsIntervals: number; log: { file: string; vacuumEvents: number } | null; failures: string[] };
  host?: { records: number; thermalSamples: number; sampleSeconds: number };
};

function renderRequestCounts(counts: DiagnosticReconciliation['requestOutcomes']['counts']) {
  if (!counts.length) return [];
  return [
    '',
    '| Lane | Classification | Client outcome | Server outcome | Server reason | Count | Request IDs |',
    '| --- | --- | --- | --- | --- | ---: | --- |',
    ...counts.map(row => `| ${diagnosticLaneLabels[row.lane]} | ${row.classification} | ${row.client} | ${row.server} | ${row.reason ?? '—'} | ${row.count} | ${row.exampleIds.join(', ') || '—'} |`),
    '',
    'The per-arm capture lists every request exception.',
    '',
  ];
}

type ServerPhases = ReturnType<typeof appEvidence>['byLane'];

function renderChannelListTimings(server?: ServerPhases, steady?: ArmDiagnostics['steadyChannelList']) {
  const row = (lane: 'channels' | 'reader', scope: string, phases: ServerPhases[string]['phasesUs']) => {
    const auth = phases.channel_list_auth_hold, data = phases.channel_list_data_hold, counts = phases.channel_counts_sql;
    const hold = (phase: typeof auth) => phase?.mean == null ? 'unavailable' : `${(phase.mean / 1000).toFixed(3)} ms (n=${phase.count})`;
    return `- ${diagnosticLaneLabels[lane]} (${scope}) · Auth checkout mean ${hold(auth)}, data checkout mean ${hold(data)}. ` +
      `Sampled count SQL mean ${counts?.mean?.toFixed(1) ?? 'unavailable'} µs, p50/p95 ${counts?.p50?.toFixed(1) ?? 'unavailable'}/${counts?.p95?.toFixed(1) ?? 'unavailable'} µs (n=${counts?.count ?? 0}).`;
  };
  return (['channels', 'reader'] as const).flatMap(lane => {
    const phases = server?.[lane]?.phasesUs;
    if (!phases || !(phases.channel_list_auth_hold || phases.channel_list_data_hold || phases.channel_counts_sql)) return [];
    const full = row(lane, 'full arm window, including drain', phases);
    return steady ? [full, row(lane, 'steady interval used for CPU and request rates', steady[lane])] : [full];
  });
}

function renderAdmission(admission?: ArmDiagnostics['admission']) {
  if (!admission) return [];
  if (admission.status === 'not applicable') return [
    '- Per-pool acquire waits and Channel-list admission execution rate · not applicable.',
  ];
  const number = (us: number | string | null) => us ?? 'unavailable';
  const poolRows = Object.entries(admission.pools).map(([pool, sample]) => {
    if (!sample) return `- ${pool} acquire waits · unavailable.`;
    const waited = pool === 'send_admitted' ? `, ${sample.waitedOver1ms} waits over 1 ms` : '';
    return `- ${pool} acquire wait p50/p95/p99 (histogram bounds) · ${number(sample.p50Us)}/${number(sample.p95Us)}/${number(sample.p99Us)} µs (${sample.acquires} acquires${waited}).`;
  });
  return [...poolRows, `- Channel-list admissions across both Organizations (tickets granted, not completed executions) · ${admission.channelList ?
    admission.channelList.admittedPerSecond.toFixed(2) + '/s in complete steady sample intervals' : 'unavailable'}.`];
}

function renderArmDiagnostics(id: string, diagnostics: ArmDiagnostics, server?: ServerPhases, workload?: DiagnosticSummary) {
  const { sendTimeout, utilisation, committedMessages, postgres, host, steadyCpu, steadyRates, k6CeilingWarnings } = diagnostics;
  const { clientTimeouts, longWaits, matches, collectorFault } = sendTimeout;
  const send = workload?.lanes.send;
  const channelWait = server?.send?.phasesUs.channel_admission_wait;
  return [
    '**Report only**',
    '',
    `- Main-timeline send lane · ${sendTimeout.state}. Client timeouts ${clientTimeouts ?? 'unavailable'}, sampled admission waits over 10 s ${longWaits}, request ID matches ${matches.length}.` +
      (collectorFault && sendTimeout.state !== 'collector fault' ? ' A separate collector fault was observed.' : ''),
    ...(send ? [`- Main-timeline sends · ${send.accepted} HTTP 201, ${send.rejected503} HTTP 503.`] : []),
    ...(channelWait ? [`- Sampled Channel permit wait p50/p95/p99 · ${channelWait.p50 ?? 'unavailable'}/${channelWait.p95 ?? 'unavailable'}/${channelWait.p99 ?? 'unavailable'} µs (n=${channelWait.count}).`] : []),
    `- Committed Messages in the hot Channel${committedMessages?.channel ? ' ' + committedMessages.channel : ''} observed after the arm · ${committedMessages?.count ?? 'unavailable'}.`,
    ...renderAdmission(diagnostics.admission),
    ...(['channels', 'reader'] as const).flatMap(lane => {
      const latency = diagnostics.servedListLatencyMs?.[lane], row = workload?.lanes[lane];
      if (!row) return [];
      return [`- ${diagnosticLaneLabels[lane]} · ${row.accepted} successful, ${row.rejected503} HTTP 503, ${row.clientTimeouts} client timeouts. Served-list p50/p95 ${latency ?
        `${latency.p50.toFixed(2)}/${latency.p95.toFixed(2)} ms` : 'unavailable'}.`];
    }),
    ...renderChannelListTimings(server, diagnostics.steadyChannelList),
    ...(steadyCpu ? [
      `- Steady CPU · app ${steadyCpu.app?.meanCores.toFixed(3) ?? 'unavailable'}, PostgreSQL ${steadyCpu.postgres?.meanCores.toFixed(3) ?? 'unavailable'} mean cores over ${(steadyCpu.window.end - steadyCpu.window.start) / 1000} s.`,
      ...Object.entries(steadyRates ?? {}).map(([lane, rate]) => `- ${lane} in the same interval · ${rate.dispatched} dispatches (${rate.dispatchPerSecond.toFixed(2)}/s), ${rate.completed} client outcomes (${rate.completionPerSecond.toFixed(2)}/s).`),
    ] : []),
    ...(workload ? [`- Dropped iterations by lane · ${Object.entries(workload.lanes)
      .map(([lane, row]) => `${lane} ${row?.droppedIterations ?? 'unavailable'}`).join(', ')}.`] : []),
    ...(k6CeilingWarnings?.length ? [`- k6 VU ceilings reached · ${[...new Set(k6CeilingWarnings
      .map(row => `${row.scenario} ${row.maxVUs}`))].join(', ')}.`] : []),
    `- Per-Channel utilisation · ${utilisation.fraction === null ? 'unavailable' : (100 * utilisation.fraction).toFixed(1) + '%'}` +
      ` at ${utilisation.offeredPerSecond}/s with admitted_work p50 ${utilisation.admittedWorkP50Us ?? 'unavailable'} µs and one permit.`,
    ...(postgres ? [
      `- PostgreSQL · ${postgres.tableSnapshots}/2 table snapshots, log_autovacuum_min_duration ${postgres.logAutovacuumMinDurationMs ?? 'unavailable'} ms, ` +
      `${postgres.activitySamples} all-backend activity samples, ${postgres.countsIntervals} usable Channel-list counts statement intervals (sample period ${postgres.sampleSeconds} s).`,
      `- PostgreSQL container log · ${postgres.log ? `[${postgres.log.file}](${postgres.log.file}) with ${postgres.log.vacuumEvents} autovacuum or autoanalyze events` : 'unavailable'}.`,
      ...(postgres.failures.length ? [`- Missing PostgreSQL readings · ${[...new Set(postgres.failures)].join(', ')}.`] : []),
    ] : ['- Supplemental PostgreSQL capture unavailable.']),
    ...(host ? [`- Ubuntu host · ${host.records}/2 host records and ${host.thermalSamples} thermal samples (sample period ${host.sampleSeconds} s).`] : []),
    `- [Per-arm capture](DIAGNOSTIC-${id}.json)`, '',
    ...renderRequestCounts(diagnostics.requestOutcomes?.counts ?? []),
  ];
}

export function renderDiagnostic(arms: { step: Step; problem?: string; checks: DiagnosticCheck[];
  clock?: DiagnosticReconciliation['clock']; diagnostics?: ArmDiagnostics; server?: ServerPhases; workload?: DiagnosticSummary }[],
  skipped: string[], complete: boolean, readLanes: ReadLanes,
  attribution?: string, armLabel?: string) {
  return [
    '# Part D diagnostic', '',
    ...(armLabel === undefined ? [] : [`**${armLabel}**`, '']),
    ...(attribution === undefined ? [] : [`**${attribution}**`, '']),
    `Main-timeline send performance under mixed read load${readLanes === 'channels' ? '' : ' and the Topic-list change'}. DIAGNOSTIC evidence: false.`,
    '', ...diagnosticScope.notEvaluated.map(row => `- **${row.status}** — ${row.metric}`),
    '', diagnosticScope.sendTopicRecord, '',
    ...(!complete ? ['**NOT EVALUATED** — A/B comparison requires two complete, matched captures.', ''] : []),
    ...arms.flatMap(arm => [
      `## ${stepId(arm.step)}`, '',
      ...(arm.clock ? [`Wall-clock elapsed ${arm.clock.wallMs.toFixed(1)} ms, monotonic elapsed ${arm.clock.monotonicMs.toFixed(1)} ms, drift ${arm.clock.driftMs.toFixed(1)} ms.`, ''] : []),
      ...(arm.clock ? (['start', 'end'] as const).map(boundary => {
        const reading = arm.clock?.[boundary];
        return `Docker VM minus host clock offset at arm ${boundary} ${reading ?
          `was ${reading.offsetMs.toFixed(1)} ms (round trip ${reading.roundTripMs} ms)` : 'was unavailable'}.`;
      }).concat('') : []),
      ...(arm.problem ? [`**NOT EVALUATED** — Arm attribution (${arm.problem}).`, ''] : []),
      ...arm.checks.map(row => `- **${row.status}** — ${row.metric}${row.reasons.length ? ` (${row.reasons.join('; ')})` : ''}`),
      '',
      ...(arm.diagnostics ? renderArmDiagnostics(stepId(arm.step), arm.diagnostics, arm.server, arm.workload) : []),
    ]),
    ...skipped.map(id => `- **NOT EVALUATED** — ${id} (arm skipped)`),
    '', 'See DIAGNOSTIC-results.json and the per-arm JSON files for collector records and raw values.', '',
  ].join('\n');
}
