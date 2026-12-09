import type { breakdownArm } from './breakdown-summary.ts';
import { sqlTimers, sqlTimerNames } from './breakdown-timing-records.ts';
import { speedUpOptions } from './breakdown-options.ts';
import { timerOverhead } from './breakdown-timer-overhead.ts';

const label = 'DIAGNOSTIC / NOT EVIDENCE';
type Arm = ReturnType<typeof breakdownArm>;
type Distribution = NonNullable<Arm['timing']>['phaseMs']['channel_hold'];
const show = (value: string | number | null | undefined) => typeof value === 'number' ? Number(value.toFixed(3)).toString() : value ?? 'unavailable';
const table = (header: string[], rows: (string | number | null | undefined)[][]) => [
  `| ${header.join(' | ')} |`, `| ${header.map(() => '---').join(' | ')} |`,
  ...rows.map(row => `| ${row.map(show).join(' | ')} |`), '',
];

const sources = [
  ['admitted_work and Channel permit hold', 'One interval from the Channel grant to release. It includes preparation, waiting for the global writer permit, writer checkout, persistence through COMMIT, and connection release.'],
  ['Permit waits and global writer permit hold', 'Channel and global semaphore acquire intervals, plus grant to release for the global permit.'],
  ['Preparation', 'Full prepare call plus normalisation, Search term extraction and Mention extraction on the blocking worker.'],
  ['16 SQL steps', 'Monotonic application timings for individual SQL calls from BEGIN through COMMIT. PostgreSQL pg_stat_statements is a separate executor-side view, with shared SQL shapes and nested statements.'],
  ['Lock waits', 'pg_stat_activity active wait samples and heavyweight lock waits in log_lock_waits over deadlock_timeout.'],
  ['WAL and COMMIT waits', 'pg_stat_wal volume, pg_stat_io per backend type and object, and pg_stat_activity COMMIT wait observations.'],
  ['Overlap and unexplained time', 'Monotonic request and phase intervals. The child sum uses leaf timers to exclude double counting the preparation and permit parents.'],
  ['Timer overhead', 'Stock and timed images of the same product SHA, paired per workload. PostgreSQL sampling follows the same schedule within each pair.'],
];

const distributionHeader = ['Time in ms', 'Count', 'Mean', 'p50', 'p95', 'p99'];
const distribution = (name: string, row?: Distribution) => [name, row?.count, row?.mean, row?.p50, row?.p95, row?.p99];

function renderTimers(a: Arm) {
  const timing = a.timing;
  const phase = timing?.phaseMs;
  return [
    '### Send timers', '',
    ...table(distributionHeader, [
      distribution('admitted_work', phase?.channel_hold),
      distribution('Channel permit hold (all observed holders)', timing?.observedChannelHoldMs),
      distribution('Channel permit wait', phase?.channel_wait),
      distribution('Global writer permit hold', phase?.global_hold),
      distribution('Global writer permit wait', phase?.global_wait),
      distribution('Preparation', phase?.preparation),
      distribution('Normalisation', phase?.normalisation),
      distribution('Search term extraction', phase?.search_extraction),
      distribution('Mention extraction', phase?.mention_extraction),
      distribution('Preparation outside worker timers', timing?.preparationOutsideWorkerMs),
      distribution('Writer checkout', phase?.writer_checkout),
      distribution('HTTP request span (recorded cohort)', timing?.sampledRequestMs),
    ]),
    'Phase distributions use fresh Sends matched to HTTP 201s unless marked otherwise. Records cover every released Channel holder and HTTP 201, plus one in 32 remaining request IDs. HTTP intervals cover server middleware and can end while detached Send work continues.',
    `Reconciliation: ${show(timing?.ids.accepted)} client 201s, ${show(timing?.ids.matched)} matched 201s, ${show(timing?.ids.complete)} fresh 201s with all phases, ${show(timing?.ids.freshCommits)} app commits, ${show(a.capacity.committed)} DB commits, ${show(timing?.ids.mismatches)} timing ID or phase mismatches, and ${show(timing?.ids.invalid)} invalid records.`,
    '', '### Send SQL round trips', '',
    ...table(distributionHeader, sqlTimerNames.map(name => distribution(sqlTimers[name], phase?.[name]))),
    'Application SQL timers include the driver round trip and task resumption. PostgreSQL timing and waits can already be included in these intervals.',
    '', '### Interval accounting', '',
    ...table(distributionHeader, [
      distribution('Leaf phase sum', timing?.childSumMs),
      distribution('Overlapping leaf time (sum − union)', timing?.childOverlapMs),
      distribution('Unexplained (admitted_work − leaf sum)', timing?.unexplainedMs),
      distribution('Time outside all leaves (admitted_work − leaf union)', timing?.outsideChildrenMs),
    ]),
    'The leaf timers cover worker extraction, global wait, writer checkout and SQL. Residual includes preparation scheduling, work between calls and connection release.',
    ...table(['Offered-window intervals', 'Sum ms', 'Union ms', 'Overlap ms', 'Peak concurrent'], [
      ['Recorded Send HTTP requests', timing?.requestsInWindow?.sumMs, timing?.requestsInWindow?.unionMs,
        timing?.requestsInWindow?.overlapMs, timing?.requestsInWindow?.maxConcurrent],
      ['Send Channel holds', timing?.channelInWindow?.sumMs, timing?.channelInWindow?.unionMs,
        timing?.channelInWindow?.overlapMs, timing?.channelInWindow?.maxConcurrent],
    ]),
    'HTTP overlap reflects the recorded cohort. Channel occupancy covers recorded Send holds and excludes Move time. Offered-window clipping uses the process clock anchor and the arm clock checks.',
    '',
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
    `## ${a.step} · ${a.timers}`, '',
    `Capture ${a.captureProblems.length ? 'incomplete. ' + a.captureProblems.join('. ') : 'complete'}.`, '',
    ...(a.coverageLimitations.length ? [`Server-side read failure correlation unavailable (${a.coverageLimitations.join(', ')}).`, ''] : []),
    ...table(['Original criterion', 'Status', 'Observation'], [
      ['No Send client timeouts', criteria.noSendClientTimeout, workload?.send?.clientTimeouts],
      ['No channel_queue_full on Sends', criteria.channelQueue.status,
        `${show(criteria.channelQueue.minimumSendQueueFull)} minimum from stock aggregate. ${show(workload?.send?.rejected503)} Send 503 responses.`],
      ['Per-Channel utilisation below 100%', criteria.perChannelUtilisationBelow100Percent, `${show(c.demandPercent)}% at the target rate, using mean Channel hold`],
    ]),
    ...table(['Lane', 'Attempts', 'Accepted', '503', 'Client timeouts', '429', 'Transport errors', 'Other errors',
      'Dropped iterations', 'Accepted p50 ms', 'Accepted p95 ms'],
      Object.entries(workload ?? {}).map(([name, lane]) => [name, lane.attempted, lane.accepted, lane.rejected503, lane.clientTimeouts,
        lane.rejected429, lane.transportErrors, lane.otherErrors, lane.droppedIterations, a.clientLatenciesMs[name]?.p50,
        a.clientLatenciesMs[name]?.p95])),
    `Mean cores in the offered window: app ${show(a.cpu?.app?.meanCores)}, PostgreSQL ${show(a.cpu?.postgres?.meanCores)}.`, '',
    ...table(['Accepted Sends', 'DB committed', 'Offered seconds', 'Accepted/s', 'Effective ms/accepted', 'Budget (ms)', 'Gap (ms)'],
      [[c.accepted, c.committed, c.seconds, c.perSecond, c.perAcceptedMs, c.targetMs, c.gapMs]]),
    'Accepted/s uses all 201s from the offered cohort including drain completions, divided by the offered seconds. Effective ms/accepted is its reciprocal.',
    'The stock send_channel_queue counter combines Sends and Moves and is emitted every 60 s. Subtracting all Move attempts gives a lower bound when a window sample exists.',
    '',
    ...table(['Accepted Send HTTP duration (ms)', 'Mean', 'p50', 'p95', 'p99'], [
      ['k6', a.clientHttpMs.mean, a.clientHttpMs.p50, a.clientHttpMs.p95, a.clientHttpMs.p99],
    ]),
    ...(a.timers === 'timed' ? renderTimers(a) : []),
    `Stock writer checkout histogram edges (p50/p95/p99 in µs) are ${show(checkout?.p50Us)} / ${show(checkout?.p95Us)} / ${show(checkout?.p99Us)} across ${show(checkout?.acquires)} Send and Move acquires. PostgreSQL counter snapshots (Unix ms) are ${show(db.window.before)} and ${show(db.window.after)}.`, '',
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
    '', '### Throughput reconciliation', '',
    ...table(['Count-matched Send SQL step', 'Calls', 'PostgreSQL ms per accepted Send'],
      (db.exclusiveSql ?? []).map(row => [row.step, row.calls, row.msPerAccepted])),
    `The count-matched subset accounts for ${show(c.knownSqlMs)} ms per accepted Send. Effective interval minus that subset is ${show(c.effectiveIntervalOutsideCountMatchedSqlMs)} ms. The PostgreSQL subset is counted separately from the application residual.`,
    ...(a.timers === 'timed' ? [
      `Mean hold alone implies ${show(c.holdOnlyPerSecond)} Sends/s with a continuously busy permit. Effective ms per accepted Send minus mean hold is ${show(c.effectiveIntervalMinusHoldMs)} ms. Send holds cover ${show(a.timing?.channelBusyPercent)}% of the offered window, and ${show(a.timing?.acceptedInWindow)} HTTP 201s completed inside it. Compare window occupancy and drain completions when interpreting the difference.`,
    ] : []),
    '', '### PostgreSQL sampler overhead', '',
    ...table(['Sampler', 'Interior start (Unix ms)', 'Interior end (Unix ms)', 'Seconds', 'Send 201 completions', 'Completions/s'],
      o.windows.map(row => [row.on ? 'on' : 'off', row.interiorStart, row.interiorEnd, row.seconds, row.accepted, row.acceptedPerSecond])),
    `Sampler on/off completion rates ${show(o.comparison.on)} / ${show(o.comparison.off)} per second (${show(o.comparison.relativeChangePercent)}% relative change). Load and queue carryover can affect this comparison. The sampled SQL used ${show(o.sampler?.execMs)} executor-ms in ${show(o.sampler?.calls)} calls. Issued ${show(o.issued)}, skipped ${show(o.skippedTicks)} busy ticks.`,
    ...(a.timers === 'timed' ? [
      '', '### Speed-up options', '',
      `A sole Channel permit has a ${show(c.targetMs)} ms mean budget at ${show(c.targetPerSecond)} Sends/s. The observed effective interval is ${show(c.gapMs)} ms over budget. Each ceiling below models removing that option's measured time from the matched mean hold. Savings interact and batching remains unmeasured.`, '',
      ...table(['Option', 'Ceiling ms saved', 'Remaining mean ms', 'Modelled Sends/s', 'Interpretation'],
        speedUpOptions(a).map(row => [row.option, row.ceilingMs, row.remainingMs, row.modelledPerSecond, row.interpretation])),
    ] : []),
  ];
}

export function renderBreakdown(commit: string, arms: Arm[], skipped: string[], complete: boolean, cleanupIssues: string[]) {
  const overhead = timerOverhead(arms);
  const json = { label, mode: 'DIAGNOSTIC', evidence: false, issue: 1321, commit, complete, cleanupIssues, skipped, sources, arms,
    timerOverhead: overhead,
    speedUpOptions: Object.fromEntries(arms.filter(arm => arm.timers === 'timed').map(arm => [arm.step, speedUpOptions(arm)])) };
  const markdown = [
    `# #1321 D-100 Send breakdown — ${label}`, '',
    `Product SHA ${commit}. One attempt with four D-100 windows at 250 Sends/s and all read lanes. Each workload runs once per image.`,
    `Capture ${complete ? 'complete' : 'incomplete'}. Skipped arms ${skipped.join(', ') || 'none'}. Cleanup issues ${cleanupIssues.join(', ') || 'none'}.`, '',
    ...table(['Requested measure', 'Source and coverage'], sources),
    'Each timed record is one INFO event containing monotonic timestamps. The paired control uses the stock image and the same fixture, arrival schedule, client diagnostics and PostgreSQL settings.',
    '', '## Application timer overhead', '',
    ...table(['Workload', 'Stock accepted/s', 'Timed accepted/s', 'Rate change (%)', 'Δ effective ms/Send', 'Δ HTTP p95 ms', 'Δ app cores', 'Δ PG cores'],
      overhead.map(row => [row.step, row.stockPerSecond, row.timedPerSecond, row.relativeChangePercent,
        row.effectiveMsPerAcceptedDelta, row.p95HttpMsDelta, row.appCoresDelta, row.postgresCoresDelta])),
    'Differences are timed minus stock. One pair per workload estimates overhead including log emission. Order reverses between workloads. Thermal, fixture and load variation can contribute to the difference.',
    'The sampler uses one persistent connection at 100 ms, at most one query in flight, a 500 ms statement timeout and at most 320 queries per arm. Track I/O timing and lock logging apply only to the disposable cluster. The same k6 diagnostics run throughout.',
    'auto_explain and log_nested_statements stay off. Plans would add logging overhead and would leave COMMIT and application timings uncovered. The existing pg_stat_statements.track=all collects nested execution counters.',
    '',
    ...arms.flatMap(renderArm),
  ].join('\n') + '\n';
  return { json, markdown };
}
