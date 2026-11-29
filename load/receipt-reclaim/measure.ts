import { setTimeout as sleep } from 'node:timers/promises';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { nearestRank } from '../harness-core/nearest-rank.ts';
import { fixture } from './fixture.ts';
import { cutoff, judge, sweep, type Boundary } from './judge.ts';
import { purgeDurations, purgeEvent } from './logs.ts';
import { sample } from './sample.ts';
import { stack } from './stack.ts';
import { pollInitial, waitUntil, writeArrivals, type Clock } from './workload.ts';
import type { Cell } from './cells.ts';
import type { CpuSets } from '../harness-core/cpusets.ts';
import type { SqlSession } from './sql.ts';

type Stack = ReturnType<typeof stack>;
type LogStream = ReturnType<Stack['appLogs']>;
const events = (log: string) => log.trim().split('\n').filter(Boolean).map(purgeEvent)
  .filter(event => event !== null);

async function observe(log: LogStream, cell: Cell, f: ReturnType<typeof fixture>, sql: SqlSession, clock: Clock) {
  const boundaries: Boundary[] = [];
  const warnings: NonNullable<ReturnType<typeof purgeEvent>>[] = [];
  let lastCompleteUs: number | undefined;
  let ready = false;
  for await (const line of createInterface({ input: log.stderr })) {
    const event = purgeEvent(line);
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
  return { boundaries, ready };
}

export async function measure(cell: Cell, out: string, image: string, signal: AbortSignal, sets?: CpuSets,
  startSampling: () => void = () => {}) {
  const dbStack = stack(out, image, sets);
  const sessions: SqlSession[] = [];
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
    const f = fixture(cell, Date.now() * 1000);
    const seed = session('seed', false);
    await seed.query(f.seedSql);
    const actualChecksum = await seed.query(f.checksumSql);
    const seedRecord = { expectedChecksum: f.expectedChecksum, actualChecksum, taggedAtUs: f.taggedAtUs };
    await writeFile(join(out, 'seed.json'), JSON.stringify(seedRecord, null, 2) + '\n');
    if (actualChecksum !== f.expectedChecksum)
      return { cell, ...seedRecord, judgment: judge(cell, [], [], false) };

    // PostgreSQL has no per-statement latency histogram. Log app statement duration temporarily
    // on this disposable database, with parameters suppressed, and extract only purge DELETEs.
    await seed.query(`
      ALTER ROLE fukulow_app SET log_min_duration_statement = 0;
      ALTER ROLE fukulow_app SET log_parameter_max_length = 0;
      ANALYZE operation_receipts;`);
    seed.stop();
    const sampler = session('sample');
    const writer = session('expiring', false);
    const liveWriter = cell.live ? session('live', false) : undefined;
    const poller = cell.initialRows ? session('initial') : undefined;
    await Promise.all([sampler, writer, liveWriter, poller].map(sql => sql?.query('SELECT 1;')));
    stop.throwIfAborted();
    await dbStack.start(app);
    let ready = false;
    const startupDeadline = performance.now() + 10_000;
    while (performance.now() < startupDeadline) {
      const startupLog = await dbStack.logs(app);
      if (events(startupLog).some(event => event.kind === 'ready')) {
        ready = true;
        break;
      }
      await sleep(50, undefined, { signal: stop });
    }
    if (!ready) throw new Error('Server did not emit server_listening');
    // The tagged Organization falls beyond the first 32 probes, so the first tick
    // runs before the cell without visiting that Organization.
    const leadMs = 600;
    const startMs = performance.now() + leadMs;
    const startUs = (Date.now() + leadMs) * 1000;
    const clock = { startMs, startUs, endUs: startUs + cell.seconds * 1_000_000 };
    const endMs = startMs + cell.seconds * 1000;
    const arrivals = writeArrivals('expiring', cell, f, writer, clock, stop);
    const live = liveWriter ? writeArrivals('live', cell, f, liveWriter, clock, stop) : Promise.resolve(null);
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
    const [expiring, nonExpiring, initialPolls, observed] = await Promise.all([arrivals, live, polls, appWindow]);
    const [serverLog, dbLog] = await Promise.all([dbStack.logs(app), dbStack.logs(db)]);
    await writeFile(join(out, 'server.jsonl'), serverLog);

    const inWindow = events(serverLog).filter(event => event.atUs >= clock.startUs && event.atUs < clock.endUs);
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
    const judgment = judge(cell, boundaries, initialPolls, true);
    return {
      cell, ...seedRecord, startUs, endUs: clock.endUs, arrivals: { expiring, live: nonExpiring }, boundaries, initialPolls, judgment,
      diagnostics: {
        warnings, tickBudgetOverruns: overruns.length,
        overrunTimestampsUs: overruns.map(event => event.atUs), purgeStatements: durations.length,
        purgeStatementP95Ms: nearestRank(durations, 0.95) ?? null,
      },
    };
  } finally {
    controller.abort();
    log?.kill();
    for (const sql of sessions) sql.stop();
    await dbStack.down();
  }
}
