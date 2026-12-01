import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nearestRank } from '../harness-core/nearest-rank.ts';
import { fixture } from './fixture.ts';
import { cutoff, judge, sweep, type Boundary } from './judge.ts';
import { events, purgeDurations, purgeEvent, type PurgeEvent } from './logs.ts';
import { sample } from './sample.ts';
import { stack } from './stack.ts';
import { mergeStartupDiagnostics } from './startup-diagnostics.ts';
import { pollInitial, waitUntil, writeLive, type Clock } from './workload.ts';
import { expiringRowsPerOrganization, minimumSeedLeadMs, seedRowsPerSecond, type Cell } from './cells.ts';
import type { CpuSets } from '../harness-core/cpusets.ts';

type Stack = ReturnType<typeof stack>;
type SqlClient = ReturnType<Stack['sql']>;
type LogStream = ReturnType<Stack['appLogs']>;

async function observe(log: LogStream, cell: Cell, f: ReturnType<typeof fixture>, sql: SqlClient, clock: Clock) {
  const boundaries: Boundary[] = [];
  const warnings: PurgeEvent[] = [];
  const nonJsonLines: string[] = [];
  let lastCompleteUs: number | undefined;
  let ready = false;
  for await (const line of createInterface({ input: log.stderr })) {
    const event = purgeEvent(line);
    if (typeof event === 'string') {
      nonJsonLines.push(event);
      continue;
    }
    if (!event || event.atUs >= clock.endUs) continue;
    if (event.kind === 'ready') ready = true;
    if (event.atUs < clock.startUs) continue;
    if (event.kind === 'warning') warnings.push(event);
    if (event.kind !== 'boundary') continue;
    const previous = boundaries.at(-1);
    const inside = warnings.filter(warning => warning.atUs > (previous?.atUs ?? clock.startUs) && warning.atUs <= event.atUs);
    const end: Boundary = {
      atUs: event.atUs,
      warnings: inside.flatMap(warning => warning.operation ?? []),
      sample: await sample(sql, f, event.atUs, cutoff(event.atUs, lastCompleteUs)),
    };
    if (previous && sweep(previous, end, cell.organizations).eligible && end.sample)
      lastCompleteUs = end.atUs;
    boundaries.push(end);
  }
  return { boundaries, ready, nonJsonLines };
}

export async function measure(cell: Cell, out: string, image: string, signal: AbortSignal, sets?: CpuSets,
  startSampling: () => void = () => {}, createStack = stack) {
  const dbStack = createStack(out, image, sets);
  const sessions: SqlClient[] = [];
  const session = (purpose: string, measured = true) => {
    const sql = dbStack.sql(purpose, measured);
    sessions.push(sql);
    return sql;
  };
  const controller = new AbortController();
  const stop = AbortSignal.any([signal, controller.signal]);
  let log: LogStream | undefined;
  try {
    const { app, db } = await dbStack.prepare();
    stop.throwIfAborted();
    const seed = session('seed', false);
    await seed.query('SELECT 1;');
    const seedStartedMs = performance.now();
    const receiptRows = cell.initialRows + expiringRowsPerOrganization(cell) * cell.active;
    const seedLeadMs = minimumSeedLeadMs + Math.ceil(receiptRows * 1000 / seedRowsPerSecond);
    const startMs = seedStartedMs + seedLeadMs;
    const startUs = (Date.now() + seedLeadMs) * 1000;
    const f = fixture(cell, startUs);
    let actualChecksum: string | null = null;
    let seedError: string | null = null;
    try {
      await seed.query(f.seedSql);
      actualChecksum = await seed.query(f.checksumSql);
    } catch (error) {
      if (performance.now() < startMs) throw error;
      seedError = error instanceof Error ? error.message : 'Seed query failed';
    }
    const seedFinishedMs = performance.now();
    const seedLate = seedFinishedMs >= startMs;
    const seedMatches = actualChecksum === f.expectedChecksum;
    const seedRecord = {
      startUs, expiringRows: f.expiringRows, expectedChecksum: f.expectedChecksum, actualChecksum,
      taggedAtUs: f.taggedAtUs, seedLeadMs, seedAndChecksumMs: seedFinishedMs - seedStartedMs, seedLate, seedError,
    };
    await writeFile(join(out, 'seed.json'), JSON.stringify(seedRecord, null, 2) + '\n');
    if (seedLate || !seedMatches) {
      const judgment: ReturnType<typeof judge> = {
        verdict: 'INVALID',
        invalid: [seedLate ? 'Seed and checksum did not finish before planned cell start' : 'Seed checksum mismatch'],
        failures: [], sweeps: [], incomplete: 0, initialRun: 0, lateSweeps: 0, lateExtraSeconds: 0,
        initialBacklog: cell.initialRows ? { reachMs: null, reachedWithinDiagnostic: false, completionMs: null } : null,
      };
      return { cell, ...seedRecord, judgment };
    }

    // PostgreSQL has no per-statement latency histogram. Log app statement duration temporarily
    // on this disposable database, with parameters suppressed, and extract only purge DELETEs.
    await seed.query(`
      ALTER ROLE fukulow_app SET log_min_duration_statement = 0;
      ALTER ROLE fukulow_app SET log_parameter_max_length = 0;
      ANALYZE operation_receipts;`);
    seed.stop();
    const sampler = session('sample');
    const liveWriter = cell.live ? session('live', false) : undefined;
    const poller = cell.initialRows ? session('initial') : undefined;
    await Promise.all([sampler, liveWriter, poller].map(sql => sql?.query('SELECT 1;')));
    stop.throwIfAborted();
    // Start discovery close to the fixed cell start so it cannot drain the
    // tagged Organization during setup. It lies beyond the first 32 probes.
    await waitUntil(startMs - 600, stop);
    await dbStack.start(app);
    let ready = false;
    let startupNonJsonLines: string[] = [];
    const startupDeadline = performance.now() + 10_000;
    while (performance.now() < startupDeadline) {
      const startupLog = await dbStack.logs(app);
      const pollNonJsonLines: string[] = [];
      const listening = events(startupLog, pollNonJsonLines).find(event => event.kind === 'ready');
      startupNonJsonLines = mergeStartupDiagnostics(startupNonJsonLines, pollNonJsonLines);
      if (listening) {
        if (listening.atUs >= startUs) throw new Error('Server did not start before planned cell start');
        ready = true;
        break;
      }
      await sleep(50, undefined, { signal: stop });
    }
    if (!ready) throw new Error('Server did not emit server_listening');
    const clock = { startMs, startUs, endUs: startUs + cell.seconds * 1_000_000 };
    const endMs = startMs + cell.seconds * 1000;
    const live = liveWriter ? writeLive(cell, f, liveWriter, clock, stop) : Promise.resolve(null);
    const polls = poller ? pollInitial(cell, f, poller, clock, stop) : Promise.resolve([]);
    const appWindow = (async () => {
      await waitUntil(startMs, stop);
      startSampling();
      log = dbStack.appLogs(app);
      const closed = once(log, 'close');
      const observations = observe(log, cell, f, sampler, clock);
      return Promise.race([
        (async () => {
          // Reconcile with the final Docker log, including a boundary buffered at the deadline.
          await waitUntil(endMs + 250, stop);
          log?.kill();
          await closed;
          return observations;
        })(),
        observations.then(result => {
          if (performance.now() < endMs) throw new Error('Server log stream closed before cell end');
          return result;
        }),
      ]);
    })();
    const [nonExpiring, initialPolls, observed] = await Promise.all([live, polls, appWindow]);
    const [serverLog, dbLog] = await Promise.all([dbStack.logs(app), dbStack.logs(db)]);
    await writeFile(join(out, 'server.jsonl'), serverLog);

    const finalNonJsonLines: string[] = [];
    const inWindow = events(serverLog, finalNonJsonLines).filter(event => event.atUs >= clock.startUs && event.atUs < clock.endUs);
    const expectedBoundaries = inWindow.filter(event => event.kind === 'boundary');
    const warnings = inWindow.filter(event => event.kind === 'warning');
    const overruns = inWindow.filter(event => event.kind === 'overrun');
    let observedIndex = 0;
    const boundaries = expectedBoundaries.map((event, i) => {
      const previousUs = expectedBoundaries[i - 1]?.atUs ?? clock.startUs;
      const operations = warnings.filter(warning => warning.atUs > previousUs && warning.atUs <= event.atUs)
        .flatMap(warning => warning.operation ?? []);
      const boundary = observed.boundaries[observedIndex];
      if (event.atUs === boundary?.atUs) {
        observedIndex++;
        return { ...boundary, warnings: operations };
      }
      return { atUs: event.atUs, warnings: operations, sample: null };
    });
    if (!observed.ready || observedIndex !== observed.boundaries.length) throw new Error('Server log observation failed');
    const durations = purgeDurations(dbLog, clock.startUs, clock.endUs);
    await writeFile(join(out, 'purge-statement-ms.json'), JSON.stringify(durations) + '\n');
    const judgment = judge(cell, boundaries, initialPolls, true, { live: nonExpiring });
    return {
      cell, ...seedRecord, endUs: clock.endUs, arrivals: { live: nonExpiring }, boundaries, initialPolls, judgment,
      diagnostics: {
        warnings, tickBudgetOverruns: overruns.length,
        overrunTimestampsUs: overruns.map(event => event.atUs), purgeStatements: durations.length,
        purgeStatementP95Ms: nearestRank(durations, 0.95) ?? null,
        nonJsonLines: { startup: startupNonJsonLines, live: observed.nonJsonLines, final: finalNonJsonLines },
      },
    };
  } finally {
    controller.abort();
    log?.kill();
    for (const sql of sessions) sql.stop();
    await dbStack.down();
  }
}
