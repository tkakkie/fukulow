import type { breakdownArm } from './breakdown-summary.ts';

const label = 'DIAGNOSTIC / NOT EVIDENCE';
type Arm = ReturnType<typeof breakdownArm>;
const show = (value: string | number | null | undefined) => typeof value === 'number' ? Number(value.toFixed(3)).toString() : value ?? 'unavailable';
const table = (header: string[], rows: (string | number | null | undefined)[][]) => [
  `| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`,
  ...rows.map(row => `| ${row.map(show).join(' | ')} |`), '',
];

const sources = [
  ['admitted_work mean, p50, p95 and p99', 'Unavailable. Needs a monotonic timer around persist_admitted on stock main.'],
  ['Channel permit hold distribution', 'Unavailable. Needs timestamps at Channel permit grant and actual release, including preparation, global admission and interrupted cleanup.'],
  ['Normalisation', 'Unavailable. Needs a timer in the blocking preparation job.'],
  ['Search term extraction', 'Unavailable. Needs its own timer in the blocking preparation job.'],
  ['Mention extraction', 'Unavailable. Needs its own timer in the blocking preparation job.'],
  ['Writer checkout', 'Production INFO pool_stats v3, send_admitted only. Histogram bucket upper bounds across Send and Move. Exact Send-only times, mean and request joins need application timers.'],
  ['SQL step time', 'PostgreSQL pg_stat_statements executor/utility times by query ID and SQL shape. Shared statements mix routes. Per-Send SQL round trip distributions and request attribution need application timers.'],
  ['Lock waits', 'pg_stat_activity active wait samples, plus log_lock_waits for heavyweight waits over deadlock_timeout. Short waits can be missed.'],
  ['WAL and COMMIT waits', 'pg_stat_wal volume, pg_stat_io per backend type and object, and pg_stat_activity COMMIT wait observations. pg_stat_statements supplies mixed-route COMMIT execution time.'],
  ['Request-level overlap and unexplained time', 'Unavailable. Needs a common monotonic clock and request/connection correlation for interval unions and exclusive time.'],
  ['Observer overhead', 'Sampler on/off windows, query counts and SQL elapsed time. The PostgreSQL timing switches and k6 metrics stay enabled across the comparison.'],
];

function improvements(a: Arm) {
  const gap = a.capacity.gapMs;
  const steps = a.database.exclusiveSql;
  const find = (step: string) => steps?.find(row => row.step === step)?.msPerAccepted ?? null;
  const commit = a.database.statements.find(row => row.step === 'COMMIT' && row.topLevel)?.meanMs ?? null;
  const eight = 8 * a.capacity.targetMs;
  return [
    ['Skip empty Mention writes/lookup', `Count-matched Mention insert execution ${show(find('Mention insert'))} ms/Send. The identity lookup is shared. The avoided round-trip cost is unavailable.`],
    ['Fuse admission checks/transaction setup', 'Use the visibility, context, key and lock statement rows to identify candidates. SQLx round trips, RLS scope and snapshot boundaries still need to be accounted for.'],
    ['Prepare before taking the Channel permit', 'Normalisation and extraction savings are unquantified. Any design needs to preserve ticket ordering and bound the retained preparation work.'],
    ['Pipeline transaction setup before the ordering gate', `Shared BEGIN/context and writer checkout are diagnostic context. The required saving is ${show(gap)} ms per accepted Send at the observed rate. The overlap with Channel admission is unknown.`],
    ['Cheaper synchronous Search writes', `Count-matched Search insert execution ${show(find('Search term insert'))} ms/Send. Use the WAL counters to assess write volume. Keep Search atomic with the Send.`],
    ['Group COMMIT alone', `Mixed-route COMMIT mean ${show(commit)} ms/call is context for the required ${show(gap)} ms saving. Eight Sends and their durable COMMIT have a ${show(eight)} ms group budget at 250/s.`],
    ['Group COMMIT with set-based writes', `At 3 ms of per-Send work, eight Sends leave ${show(eight - 24)} ms for shared work. Current timings cannot validate batching savings. Preserve contiguous ticket order, per-Send RLS and authorisation, same-key receipts, durable atomic acknowledgement, and Move boundaries.`],
  ];
}

function renderArm(a: Arm) {
  const { capacity: c, criteria, database: db, writerCheckout: checkout, overhead: o, workload } = a;
  const stepForWait = (row: NonNullable<Arm['database']['waits']>['rows'][number]) =>
    row.commit ? 'COMMIT' : db.statements.find(s => s.topLevel && s.queryId === row.queryId)?.step ?? 'Unclassified';
  const sqlWaits = db.waits?.rows ?? [];
  const io = db.io ?? [];
  const waitRows = sqlWaits.map(row => [stepForWait(row), row.queryId, row.type, row.event, row.observations, row.estimatedBackendMs]);
  return [
    `## ${a.step}`, '',
    `Capture ${a.captureProblems.length ? 'incomplete. ' + a.captureProblems.join('. ') : 'complete for available stock sources'}.`, '',
    ...(a.coverageLimitations.length ? [`Server-side read failure correlation unavailable (${a.coverageLimitations.join(', ')}).`, ''] : []),
    ...table(['Original criterion', 'Status', 'Observation'], [
      ['No Send client timeouts', criteria.noSendClientTimeout, workload?.send?.clientTimeouts],
      ['No channel_queue_full on Sends', criteria.channelQueue.status,
        `${show(criteria.channelQueue.minimumSendQueueFull)} minimum from stock aggregate. ${show(workload?.send?.rejected503)} Send 503 responses.`],
      ['Per-Channel utilisation below 100%', criteria.perChannelUtilisationBelow100Percent, 'Needs permit hold time'],
    ]),
    ...table(['Lane', 'Attempts', 'Accepted', '503', 'Client timeouts', 'Dropped iterations', 'Accepted p50 ms', 'Accepted p95 ms'],
      Object.entries(workload ?? {}).map(([name, lane]) => [name, lane.attempted, lane.accepted, lane.rejected503, lane.clientTimeouts,
        lane.droppedIterations, a.clientLatenciesMs[name]?.p50, a.clientLatenciesMs[name]?.p95])),
    `Mean cores in the offered window: app ${show(a.cpu?.app?.meanCores)}, PostgreSQL ${show(a.cpu?.postgres?.meanCores)}.`, '',
    ...table(['Accepted Sends', 'DB committed', 'Offered seconds', 'Accepted/s', 'Effective ms/accepted', 'Budget (ms)', 'Gap (ms)'],
      [[c.accepted, c.committed, c.seconds, c.perSecond, c.perAcceptedMs, c.targetMs, c.gapMs]]),
    'Accepted/s uses all 201s from the offered cohort including drain completions, divided by the offered seconds. Effective ms/accepted is its reciprocal.',
    'The stock send_channel_queue counter combines Sends and Moves and is emitted every 60 s. Subtracting all Move attempts gives a lower bound when a window sample exists.',
    '',
    ...table(['Time in ms', 'Mean', 'p50', 'p95', 'p99'], [
      ['admitted_work', null, null, null, null], ['Channel permit hold', null, null, null, null],
      ['Normalisation', null, null, null, null], ['Search term extraction', null, null, null, null], ['Mention extraction', null, null, null, null],
      ['Admitted writer checkout (upper bucket edge)', null, ...([checkout?.p50Us, checkout?.p95Us, checkout?.p99Us]
        .map(value => typeof value === 'number' ? value / 1000 : value ? '>5000' : null))],
      ['k6 Send 201 HTTP duration', a.clientHttpMs.mean, a.clientHttpMs.p50, a.clientHttpMs.p95, a.clientHttpMs.p99],
    ]),
    `Checkout rows cover ${show(checkout?.acquires)} acquires. PostgreSQL counter snapshot times (Unix ms) are ${show(db.window.before)} and ${show(db.window.after)}. Readback settings and query counters are in JSON.`, '',
    '### PostgreSQL SQL steps', '',
    ...table(['SQL step', 'Query ID', 'Level', 'Calls', 'Total ms', 'Mean ms', 'Min ms', 'Max ms', 'WAL bytes'],
      db.statements.map(row => [row.step, row.queryId, row.topLevel ? 'top' : 'nested', row.calls, row.totalMs,
        row.meanMs, row.minMs, row.maxMs, row.walBytes])),
    ...(db.statementCountersIntact ? [] : ['Statement counters could not be validated.', '']),
    '### Locks, COMMIT and WAL', '',
    `Active app backends sampled over ${show(db.waits?.coveredMs)} ms of sampler-on offered time. Wait estimates are backend-ms in that covered time. Short waits and unsampled intervals remain unknown.`, '',
    ...table(['SQL step', 'Query ID', 'Wait type', 'Event', 'Observations', 'Estimated backend-ms'], waitRows),
    ...table(['Heavyweight lock log', 'Threshold', 'Acquired records', 'Still-waiting records', 'Summed ms', 'Union ms', 'Overlap ms'],
      [['Arm wall time', db.settings?.deadlock_timeout, db.lock?.acquired, db.lock?.stillWaiting,
        db.lock?.summedMs, db.lock?.unionMs, db.lock?.overlapMs]]),
    ...table(['WAL records', 'Full page images', 'WAL bytes', 'WAL buffers full'],
      [[db.wal?.wal_records, db.wal?.wal_fpi, db.wal?.wal_bytes, db.wal?.wal_buffers_full]]),
    ...table(['Backend', 'Object', 'Context', 'Reads', 'Read ms', 'Writes', 'Write ms', 'Syncs', 'Sync ms'],
      io.filter(row => row.object === 'wal' || Object.values(row.delta ?? {}).some(Boolean))
        .map(row => [row.backend, row.object, row.context, row.delta?.reads, row.delta?.read_time, row.delta?.writes,
          row.delta?.write_time, row.delta?.fsyncs, row.delta?.fsync_time])),
    'Lock-log intervals can overlap across backends. Sampled lock records describe the same class of waits as the lock log. WAL I/O can occur inside COMMIT and other SQL; nested SQL and waits can already be included in top-level statement duration. Keep these clocks and totals separate.',
    '', '### Unexplained time and throughput', '',
    ...table(['Count-matched Send SQL step', 'Calls', 'PostgreSQL ms per accepted Send'],
      (db.exclusiveSql ?? []).map(row => [row.step, row.calls, row.msPerAccepted])),
    `The count-matched subset accounts for ${show(c.knownSqlMs)} ms per accepted Send. Effective interval minus that subset is ${show(c.effectiveIntervalOutsideCountMatchedSqlMs)} ms. This is a throughput proxy covering all remaining work, contention and idle time. The per-request unexplained interval is unavailable.`,
    '', '### Observer overhead', '',
    ...table(['Sampler', 'Interior start (Unix ms)', 'Interior end (Unix ms)', 'Seconds', 'Send 201 completions', 'Completions/s'],
      o.windows.map(row => [row.on ? 'on' : 'off', row.interiorStart, row.interiorEnd, row.seconds, row.accepted, row.acceptedPerSecond])),
    `Sampler on/off completion rates ${show(o.comparison.on)} / ${show(o.comparison.off)} per second (${show(o.comparison.relativeChangePercent)}% relative change). Load and queue carryover can affect this comparison. The sampled SQL used ${show(o.sampler?.execMs)} executor-ms in ${show(o.sampler?.calls)} calls. Issued ${show(o.issued)}, skipped ${show(o.skippedTicks)} busy ticks.`,
    '', '### Speed-up options', '',
    ...table(['Option', 'Reading at the measured load'], improvements(a)),
  ];
}

export function renderBreakdown(commit: string, arms: Arm[], skipped: string[], complete: boolean, cleanupIssues: string[]) {
  const json = { label, mode: 'DIAGNOSTIC', evidence: false, issue: 1321, commit, complete, cleanupIssues, skipped, sources, arms,
    speedUpOptions: Object.fromEntries(arms.map(arm => [arm.step, improvements(arm)])) };
  const markdown = [
    `# #1321 D-100 Send breakdown — ${label}`, '',
    `Stock app ${commit}. One D-100 round with baseline and Move arms, 250 Sends/s and all read lanes.`,
    `Capture ${complete ? 'complete' : 'incomplete'}. Skipped arms ${skipped.join(', ') || 'none'}. Cleanup issues ${cleanupIssues.join(', ') || 'none'}.`, '',
    ...table(['Requested measure', 'Source and coverage'], sources),
    'The older #758 build added INFO move_diag_timing hooks via a diagnostic patch. Stock main has INFO http_completed handler times and aggregate admission counters. Its fixed allowlist excludes SQLx query tracing, and RUST_LOG cannot add phase timers.',
    'The sampler uses one persistent connection at 100 ms, at most one query in flight, a 500 ms statement timeout and at most 320 queries per arm. Track I/O timing and lock logging apply only to the disposable cluster. The same k6 diagnostics run throughout.',
    'auto_explain and log_nested_statements stay off. Plans would add logging overhead and would leave COMMIT and application timings uncovered. The existing pg_stat_statements.track=all collects nested execution counters.',
    '',
    ...arms.flatMap(renderArm),
  ].join('\n') + '\n';
  return { json, markdown };
}
