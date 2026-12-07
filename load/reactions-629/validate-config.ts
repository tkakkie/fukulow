import { isDeepStrictEqual } from 'node:util';
import { fixture, partC } from '../slice5/config.ts';
import { cpus796 } from '../harness-core/frequency-layout.ts';
import { config } from './config.ts';

const preregisteredSeed = 'PREREG-629-v1';

type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends string ? string
  : T extends readonly (infer Item)[] ? readonly Widen<Item>[] : { [K in keyof T]: Widen<T[K]> };

export function validateConfig(candidate: Widen<typeof config> = config): string[] {
  const errors: string[] = [];
  const { replay, reclaim } = candidate;
  const { cells, fixture: data, cursorSchedule: schedule, surfaces, observer } = replay;
  if (replay.arms.B !== '6e76829ceb9af0508657bd2c54110c82ca8cf103' ||
      replay.base !== 'ae1cb3b3f2738da94af3b231c89f81175bb95e45') {
    errors.push('P-R6 requires the pinned instrumented baseline and its original base');
  }
  if (!isDeepStrictEqual(replay.blockOrder, [['B', 'A'], ['A', 'B'], ['B', 'A'], ['A', 'B']]) ||
      replay.timedRequestsPerBlock !== 1_600) errors.push('P-R6 requires four alternating blocks of 1,600 requests per arm');
  if (!isDeepStrictEqual(replay.stabilization, {
    settleMs: 2_000, cooldownMs: 2_000, quietSamples: 3, quietSampleSpacingMs: 1_000, maxQuietWaitMs: 120_000,
    maxLoadPerCpu: 0.5, maxForeignProcessCpu: 20, maxTotalForeignCpu: 80,
    dockerCpus: 10, dockerMemoryMiB: 20_480, dockerMemoryOverheadMiB: 1_024,
  }) || !isDeepStrictEqual(replay.websocketSchedule, {
    socketsPerAccount: 2, pagesPerAccount: 250, recheckIntervalMs: 30_000,
    recheckTimeoutMs: 5_000, recheckPollMs: 250, protocolBatchReserveMs: 6_000,
  }) || replay.protocolBatchSize !== 50) errors.push('P-R6 stabilization or WebSocket schedule differs from preregistration');
  if (cpus796.length !== 16 || !isDeepStrictEqual(replay.ubuntu, {
    logicalCpus: 16, maxLoadPerCpu: 0.5, maxForeignProcessCpu: 20, maxTotalForeignCpu: 80,
    quietProcessSampleMs: 500, quietPostCheckSpacingMs: 250,
    endProcessInterval: 'accepted quiet closing scan through bracket closing scan',
  })) errors.push('P-R6 Ubuntu limits differ from preregistration');

  if (data.members !== fixture.members || data.publicChannels !== fixture.channels ||
      !isDeepStrictEqual(data.replayChannels, fixture.replayChannels) || cells.a.expandMembers ||
      cells.a.reactionFraction !== 0 || cells.a.overlayPositions !== 0) errors.push('Cell a must use the unchanged #515 fixture');

  if (data.expansion.members !== 20_000 || !data.expansion.sameInBothArmsAllBlocksAndDPoints ||
      !data.expansion.recordChecksum || data.expansion.seed !== preregisteredSeed ||
      data.reactionOverlay.seed !== preregisteredSeed || !data.reactionOverlay.recordChecksum ||
      !data.creationOverlay.sameLengthAndSeedAsA || !data.creationOverlay.recordChecksum ||
      Object.values(cells).slice(1).some(cell => !cell.expandMembers)) errors.push('D4 Member expansion or matched overlays are inconsistent');

  if (data.emoji.count !== 20 || data.emoji.assignment !== 'round robin' ||
      data.emoji.order !== 'contract/reactions/emoji.json' ||
      !isDeepStrictEqual(cells.d.reactors, [200, 2_000, 20_000]) ||
      [cells.b.reactors, cells.c.reactors, ...cells.d.reactors, cells.e.reactors].some(reactors =>
        reactors <= 0 || reactors > data.expansion.members || reactors % data.emoji.count !== 0)) {
    errors.push('D4 requires the approved reactor counts with equal counts across 20 emoji');
  }

  if (cells.b.reactionFraction !== 0.5 || cells.b.reactors !== 200 || cells.b.messages !== 'distinct' ||
      cells.c.reactionFraction !== 1 || cells.c.reactors !== 2_000 || cells.c.messages !== 'distinct' ||
      cells.d.reactionFraction !== 1 || cells.d.messages !== 'distinct' ||
      cells.e.reactionFraction !== 1 || cells.e.reactors !== 2_000 || cells.e.messages !== 'one' ||
      cells.f.reactionFraction !== 1 || cells.f.messages !== 'distinct deleted' || cells.f.overlayPositions !== 50 ||
      !cells.f.seedTombstonesDirectly || cells.f.includeDeletePositions ||
      cells.f.checksumLabel !== 'probe-only, not contract-valid') errors.push('P-R6 cell definitions differ from the Issue');

  if (!schedule.sameInBothArms || !isDeepStrictEqual(schedule.a.channels, partC.cells) ||
      schedule.a.rest.window !== partC.recentWindow || schedule.a.rest.limit !== partC.limit ||
      schedule.a.websocketDepth !== partC.limit ||
      !isDeepStrictEqual(schedule.expanded.channels, fixture.replayChannels.map(channel => channel.name)) ||
      !isDeepStrictEqual(schedule.expanded.depths, { 'rest-50': [50], 'rest-200': [200], websocket: [50], 'shared-refill': [50] }) ||
      ![cells.b, cells.c, cells.d, cells.e].every(cell => cell.overlayPositions >= surfaces['rest-200'].limit) ||
      cells.c.overlayPositions !== cells.d.overlayPositions || cells.c.overlayPositions !== cells.e.overlayPositions ||
      surfaces['rest-50'].limit !== 50 || surfaces['rest-200'].limit !== 200 ||
      surfaces.websocket.limit !== 50 || surfaces['shared-refill'].limit !== 50 ||
      schedule.a.sharedRefillDepth !== surfaces['shared-refill'].limit) errors.push('Cursor schedule or page limits are inconsistent');
  if (replay.readers !== 4 || replay.discardedWarmupsPerReaderPerBlock !== 20 ||
      replay.sharedRefillSubscribers !== 4) errors.push('Invalid reader, warm-up or subscriber counts');

  const observedSurfaces = Object.keys(surfaces) as (keyof typeof surfaces)[];
  if (!isDeepStrictEqual(observer.key, ['dbid', 'userid', 'toplevel', 'queryid']) ||
      observer.bracket !== 'timed requests only' || !observer.harnessRoleExclusive || !observer.resetFunctionsObserverOnlyDuringBlocks ||
      !observer.maintenanceCountersRequireResetTimestamp ||
      !isDeepStrictEqual(observer.entryResetFields, ['stats_since', 'calls', 'buffer counters']) ||
      !isDeepStrictEqual(observer.globalResetFields, [
        'pg_stat_statements_info.stats_reset', 'pg_stat_statements_info.dealloc', 'pg_stat_database.stats_reset',
      ]) || observedSurfaces.some(surface => {
        const statements = observer.statements[surface];
        return !statements?.target.length || [...statements.target, ...statements.support].some(statement =>
          !statement.sql.trim() || !Number.isSafeInteger(statement.callsPerPage) || statement.callsPerPage <= 0);
      }) || [observer.purgerStatements.A, observer.purgerStatements.B].some(statements =>
        !statements?.length || statements.some(sql => !sql.trim())) ||
      observedSurfaces.some(surface => {
        const relations = observer.targetRelations[surface];
        return !relations?.length || relations.some(relation => !/^\w+\.\w+$/.test(relation));
      }) ||
      replay.database.rls !== 'runtime role' || replay.database.jit !== 'off' ||
      replay.database.statementTimeoutSeconds !== 10 ||
      !isDeepStrictEqual(replay.database.prepareEachCell, ['analyze', 'checkpoint', 'idle']) ||
      !replay.database.instancePerCell || replay.database.logCheckpoints !== 'on' ||
      replay.database.logAutovacuumMinDurationMs !== 0) errors.push('B3–B5 observation configuration is inconsistent');

  if (!isDeepStrictEqual(replay.budgets, {
    blockP95SpreadPercent: 10,
    a: { p50PercentOfB: 105, p95PercentOfB: 105, sameStatementAndRoundTripCounts: true },
    b: { p95PercentOfB: 120 },
    c: { p95PercentOfB: 150 },
    d: { p95PercentOf200: 110, buffersPercentOf200: 110 },
    e: { p95PercentOfC: 100, buffersPercentOfC: 100 },
    f: { p95PercentOfB: 110 },
    every: { timelineP95Ms: 100, timelineReaders: 4, timelineLimit: 50, http5xx: 0, reactionEventBytes: 2048 },
  }) || !replay.mac.timelineCeilingApplies) errors.push('P-R6 budgets differ from the Issue');

  if (!isDeepStrictEqual(reclaim.latencyBudgets, {
    reactionResponseMs: { p95: 150, p99: 300 },
    reactionToSubscriberMs: { p95: 250, p99: 500 },
    sendAckMs: { p95: 100, p99: 250 },
    sendToPeerMs: { p95: 200, p99: 500 },
    sendMaxRegressionPercent: 10,
  })) errors.push('P-R3 latency budgets differ from the Issue');

  const orgs = reclaim.organizations;
  if (reclaim.durationSeconds !== 600 || reclaim.reactionsPerSecond !== 500 || reclaim.sendsPerSecond !== 2_000 ||
      orgs.length !== 20 || orgs.filter(org => org.active).length !== 4 || orgs.filter(org => !org.active).length !== 16 ||
      new Set(orgs.map(org => org.id)).size !== orgs.length || orgs.some(org => !org.id.trim() ||
        org.receiptsPerSecond !== (org.active ? 125 : 0) || org.sendsPerSecond !== (org.active ? 500 : 0)) ||
      reclaim.seed.value !== preregisteredSeed || reclaim.seed.expiryDays !== 7 || reclaim.seed.startOffsetSeconds !== 0 ||
      reclaim.seed.endOffsetSecondsExclusive !== 600) errors.push('D6 workload or seeded expirations are inconsistent');

  const { sweep } = reclaim;
  if (sweep.minimumComplete !== 3 || sweep.baseline !== 1 || sweep.emptyAge !== 0 || sweep.totalAge !== 'max' ||
      sweep.visitOutcome !== 'server purge result' ||
      sweep.sample !== 'expired-but-present rows and age beyond expiry per Organization and total at sweep end' ||
      sweep.compare !== 'rows and oldest expired age nonincreasing relative to previous complete sweep') {
    errors.push('B7 sweep rules differ from the Issue');
  }
  if (!candidate.approvalRequiredBeforeRun || !candidate.freshGoForEachRun) errors.push('Maintainer approval and a fresh go are required');

  return errors;
}
