import { isDeepStrictEqual } from 'node:util';
import { fixture, partC } from '../slice5/config.ts';
import { config } from './config.ts';

type Widen<T> = T extends boolean ? boolean : T extends number ? number : T extends string ? string
  : T extends readonly (infer Item)[] ? readonly Widen<Item>[] : { [K in keyof T]: Widen<T[K]> };

export function validateConfig(candidate: Widen<typeof config> = config): string[] {
  const errors: string[] = [];
  const { replay, reclaim } = candidate;
  const { cells, fixture: data, cursorSchedule: schedule, surfaces, observer } = replay;
  if (!isDeepStrictEqual(replay.blockOrder, [['B', 'A'], ['A', 'B'], ['B', 'A'], ['A', 'B']]) ||
      replay.timedRequestsPerBlock !== 1_000) errors.push('P-R6 requires four alternating blocks of 1,000 requests per arm');

  if (data.members !== fixture.members || data.publicChannels !== fixture.channels ||
      !isDeepStrictEqual(data.replayChannels, fixture.replayChannels) || cells.a.expandMembers ||
      cells.a.reactionFraction !== 0 || cells.a.overlayPositions !== 0) errors.push('Cell a must use the unchanged #515 fixture');

  if (data.expansion.members !== 20_000 || !data.expansion.sameInBothArmsAllBlocksAndDPoints ||
      !data.expansion.recordChecksum || !data.expansion.seed.trim() ||
      !data.reactionOverlay.seed.trim() || !data.reactionOverlay.recordChecksum ||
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
      !Object.entries(schedule.expanded.depths).every(([surface, depths]) => {
        const limit = surfaces[surface as keyof typeof surfaces].limit;
        return depths.length > 0 && depths.every(depth => Number.isSafeInteger(depth) && depth >= limit &&
          depth <= Math.min(...[cells.b, cells.c, cells.d, cells.e].map(cell => cell.overlayPositions)) &&
          (surface !== 'websocket' && surface !== 'shared-refill' || depth === limit));
      }) || cells.c.overlayPositions !== cells.d.overlayPositions || cells.c.overlayPositions !== cells.e.overlayPositions ||
      surfaces['rest-50'].limit !== 50 || surfaces['rest-200'].limit !== 200 ||
      surfaces.websocket.limit !== 50 || surfaces['shared-refill'].limit !== 50 ||
      schedule.a.sharedRefillDepth !== surfaces['shared-refill'].limit) errors.push('Cursor schedule or page limits are inconsistent');
  if (!Number.isSafeInteger(replay.readers) || replay.readers <= 0 ||
      replay.timedRequestsPerBlock % replay.readers !== 0 ||
      !Number.isSafeInteger(replay.discardedWarmupsPerReaderPerBlock) || replay.discardedWarmupsPerReaderPerBlock <= 0 ||
      !Number.isSafeInteger(replay.sharedRefillSubscribers) || replay.sharedRefillSubscribers <= 0 ||
      replay.sharedRefillSubscribers > data.members) errors.push('Invalid reader, warm-up or subscriber counts');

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
      new Set(orgs.map(org => org.id)).size !== orgs.length || !orgs.some(org => org.active) || !orgs.some(org => !org.active) ||
      orgs.some(org => !org.id.trim() || ![org.receiptsPerSecond, org.sendsPerSecond].every(rate =>
        Number.isFinite(rate) && (org.active ? rate > 0 : rate === 0) && Number.isSafeInteger(rate * reclaim.durationSeconds))) ||
      orgs.reduce((sum, org) => sum + org.receiptsPerSecond, 0) !== reclaim.reactionsPerSecond ||
      orgs.reduce((sum, org) => sum + org.sendsPerSecond, 0) !== reclaim.sendsPerSecond ||
      !reclaim.seed.value.trim() || reclaim.seed.expiryDays !== 7 || reclaim.seed.startOffsetSeconds !== 0 ||
      reclaim.seed.endOffsetSecondsExclusive !== reclaim.durationSeconds) errors.push('D6 workload or seeded expirations are inconsistent');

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
