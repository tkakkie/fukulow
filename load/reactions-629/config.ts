// #629 PR 7 preregistration from D4–D6 (including rev 8 B2–B7).
import { fixture, partC } from '../slice5/config.ts';
import { purgerStatements, statements, targetRelations } from './statements.ts';

// The config contains only plain data. Freeze every nested object as well.
function freeze<T extends object>(value: T): Readonly<T> {
  for (const child of Object.values(value)) {
    if (child !== null && typeof child === 'object' && !Object.isFrozen(child)) freeze(child);
  }
  return Object.freeze(value);
}

export const config = freeze({
  issue: 629,
  approvalRequiredBeforeRun: true,
  freshGoForEachRun: true,
  replay: {
    arms: {
      B: '6e76829ceb9af0508657bd2c54110c82ca8cf103',
      A: '#629 candidate SHA recorded before run',
    },
    // B adds only the opt-in purger pool and visit trace to this base.
    base: 'ae1cb3b3f2738da94af3b231c89f81175bb95e45',
    sameHostInSameRun: true,
    host: 'qualified #796 Linux host, otherwise Mac under the existing rules',
    mac: { timelineCeilingApplies: true, passEvidence: 'relative only, separate from #431' },
    fixture: {
      source: '#515 recorded replay fixture',
      timedTail: 'settled',
      members: fixture.members,
      publicChannels: fixture.channels,
      replayChannels: fixture.replayChannels.map(channel => ({ ...channel })),
      reactionOverlay: { seed: 'PREREG-629-v1', recordChecksum: true },
      creationOverlay: { sameLengthAndSeedAsA: true, noMentions: true, recordChecksum: true },
      expansion: {
        members: 20_000,
        addedMembers: 'active public-Channel readers',
        sameInBothArmsAllBlocksAndDPoints: true,
        seed: 'PREREG-629-v1',
        recordChecksum: true,
      },
      emoji: { count: 20, order: 'contract/reactions/emoji.json', assignment: 'round robin' },
      expandedBaselineDiagnostic: { expandedArm: 'B', reference: 'a/B', metric: 'p95', gatesVerdict: false },
    },
    blockOrder: [['B', 'A'], ['A', 'B'], ['B', 'A'], ['A', 'B']],
    timedRequestsPerBlock: 1_600,
    samplingUnit: 'one surface, Channel case and reactor point within a cell',
    readers: partC.readers,
    discardedWarmupsPerReaderPerBlock: 20,
    stabilization: {
      settleMs: 2_000,
      cooldownMs: 2_000,
      quietSamples: 3,
      quietSampleSpacingMs: 1_000,
      maxQuietWaitMs: 120_000,
      maxLoadPerCpu: 0.5,
      maxForeignProcessCpu: 20,
      maxTotalForeignCpu: 80,
      dockerCpus: 10,
      dockerMemoryMiB: 20_480,
      dockerMemoryOverheadMiB: 1_024,
    },
    ubuntu: {
      logicalCpus: 16,
      maxLoadPerCpu: 0.5,
      maxForeignProcessCpu: 20,
      maxTotalForeignCpu: 80,
      quietProcessSampleMs: 500,
      quietPostCheckSpacingMs: 250,
      endProcessInterval: 'accepted quiet closing scan through bracket closing scan',
    },
    websocketSchedule: {
      socketsPerAccount: 2,
      pagesPerAccount: 250,
      recheckIntervalMs: 30_000,
      recheckTimeoutMs: 5_000,
      recheckPollMs: 250,
      protocolBatchReserveMs: 6_000,
    },
    protocolBatchSize: 50,
    cursorSchedule: {
      unit: 'depth from Channel tail',
      sameInBothArms: true,
      a: {
        channels: partC.cells.slice(),
        rest: { source: 'load/slice5/config.ts#replayPosition', window: partC.recentWindow, limit: partC.limit },
        websocketDepth: partC.limit,
        sharedRefillDepth: 50,
      },
      expanded: {
        channels: fixture.replayChannels.map(channel => channel.name),
        depths: { 'rest-50': [50], 'rest-200': [200], websocket: [50], 'shared-refill': [50] },
      },
    },
    surfaces: {
      'rest-50': { limit: 50, route: 'GET /api/v1/orgs/{org}/channels/{id}/events', timing: 'request start through full body' },
      'rest-200': { limit: 200, route: 'GET /api/v1/orgs/{org}/channels/{id}/events', timing: 'request start through full body' },
      websocket: { limit: 50, timing: 'send subscribe through subscribed with every position received' },
      'shared-refill': { limit: 50, timing: 'pgbench whole sequence: replay_page plus fan_out recipient authorization' },
    },
    sharedRefillSubscribers: 4,
    cells: {
      a: { expandMembers: false, reactionFraction: 0, overlayPositions: 0 },
      b: { expandMembers: true, reactionFraction: 0.5, overlayPositions: 200, messages: 'distinct', reactors: 200 },
      c: { expandMembers: true, reactionFraction: 1, overlayPositions: 200, messages: 'distinct', reactors: 2_000 },
      d: { expandMembers: true, reactionFraction: 1, overlayPositions: 200, messages: 'distinct', reactors: [200, 2_000, 20_000] },
      e: { expandMembers: true, reactionFraction: 1, overlayPositions: 200, messages: 'one', reactors: 2_000 },
      f: {
        expandMembers: true, reactionFraction: 1, overlayPositions: 50, messages: 'distinct deleted',
        seedTombstonesDirectly: true, includeDeletePositions: false,
        checksumLabel: 'probe-only, not contract-valid',
      },
    },
    database: {
      rls: 'runtime role', jit: 'off', statementTimeoutSeconds: 10,
      prepareEachCell: ['analyze', 'checkpoint', 'idle'],
      instancePerCell: true, logCheckpoints: 'on', logAutovacuumMinDurationMs: 0,
    },
    observer: {
      key: ['dbid', 'userid', 'toplevel', 'queryid'],
      role: 'separate privileged observer',
      harnessRoleExclusive: true,
      resetFunctionsObserverOnlyDuringBlocks: true,
      bracket: 'timed requests only',
      entryResetFields: ['stats_since', 'calls', 'buffer counters'],
      globalResetFields: ['pg_stat_statements_info.stats_reset', 'pg_stat_statements_info.dealloc', 'pg_stat_database.stats_reset'],
      maintenanceCountersRequireResetTimestamp: true,
      statements, purgerStatements, targetRelations,
      background: 'record exact purger and DM reclamation SQL separately from page buffers',
      buffers: 'target shared hit + read pooled over pages',
      explain: 'EXPLAIN (ANALYZE, BUFFERS) at first cursor outside bracket, diagnostic only',
    },
    samples: 'raw requests, pooled nearest rank',
    budgets: {
      blockP95SpreadPercent: 10,
      a: { p50PercentOfB: 105, p95PercentOfB: 105, sameStatementAndRoundTripCounts: true },
      b: { p95PercentOfB: 120 },
      c: { p95PercentOfB: 150 },
      d: { p95PercentOf200: 110, buffersPercentOf200: 110 },
      e: { p95PercentOfC: 100, buffersPercentOfC: 100 },
      f: { p95PercentOfB: 110 },
      every: { timelineP95Ms: 100, timelineReaders: 4, timelineLimit: 50, http5xx: 0, reactionEventBytes: 2048 },
    },
    planCheck: 'server/src/messages/tests/replay_plans.rs',
  },
  reclaim: {
    durationSeconds: 600,
    reactionsPerSecond: 500,
    sendsPerSecond: 2_000,
    organizations: [
      ...Array.from({ length: 4 }, (_, index) => ({
        id: `active-${index + 1}`, active: true, receiptsPerSecond: 125, sendsPerSecond: 500,
      })),
      ...Array.from({ length: 16 }, (_, index) => ({
        id: `idle-${index + 1}`, active: false, receiptsPerSecond: 0, sendsPerSecond: 0,
      })),
    ],
    seed: {
      value: 'PREREG-629-v1',
      expiryDays: 7,
      startOffsetSeconds: 0,
      endOffsetSecondsExclusive: 600,
      arrivalRate: 'match each Organization receipt rate with evenly spaced expirations',
    },
    sweep: {
      visitOutcome: 'server purge result',
      sample: 'expired-but-present rows and age beyond expiry per Organization and total at sweep end',
      minimumComplete: 3,
      baseline: 1,
      compare: 'rows and oldest expired age nonincreasing relative to previous complete sweep',
      emptyAge: 0,
      totalAge: 'max',
    },
    latencyBudgets: {
      reactionResponseMs: { p95: 150, p99: 300 },
      reactionToSubscriberMs: { p95: 250, p99: 500 },
      sendAckMs: { p95: 100, p99: 250 },
      sendToPeerMs: { p95: 200, p99: 500 },
      sendMaxRegressionPercent: 10,
    },
  },
} as const);

export type Surface = keyof typeof config.replay.surfaces;
export type Cell = keyof typeof config.replay.cells;
export type Arm = keyof typeof config.replay.arms;
