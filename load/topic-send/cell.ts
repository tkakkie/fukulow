import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { settleCatalogs } from '../diag-621/c3-catalog-settle.ts';
import { disableMaintenance } from '../diag-621/c3-fixture.ts';
import { cpuFile, usage } from '../diag-621/c3-observer.ts';
import { cloneDatabase } from '../diag-621/c3-plan.ts';
import { dump, json, type Runtime } from '../diag-621/c3-runtime.ts';
import { checkpoint } from '../diag-621/window.ts';
import { boundaryEvidence } from './boundary.ts';
import { client, readRates } from './client.ts';
import { databaseDelta, dbSnapshotSQL, type DbSnapshot } from './database.ts';
import { fingerprint, type seed } from './fixture.ts';
import type { frequency } from './frequency.ts';
import { cellHost } from './host.ts';
import type { Pins } from './pins.ts';
import { cellId, seconds, type Cell } from './plan.ts';
import type { Stack } from './stack.ts';
import { histogramSummary, timing } from './timing.ts';
import { admission503s, edgeBacklog, validity, type Result } from './validity.ts';
import { cellWindow } from './window.ts';

type Options = {
  out: string; root: string; fixtureDir: string; id: string; labels: string[]; pins: Pins;
  seed: Awaited<ReturnType<typeof seed>>; runtime: Runtime; stack: Stack; signal: AbortSignal;
  frequency: Awaited<ReturnType<typeof frequency>>;
  verifyPins(): unknown; sampling(): void;
};
export type Attempt = Result & { attempt: number; sampled: boolean; cleanup: boolean };

export async function recordCell(cell: Cell, o: Options, attempt: number, order: number): Promise<Attempt> {
  const dir = resolve(o.out, `${cellId(cell)}-attempt${attempt}`);
  mkdirSync(dir, { mode: 0o700 });
  const save = <T>(name: string, value: T) => { dump(resolve(dir, name + '.json'), value); return value; };
  const stop = new AbortController(), signal = AbortSignal.any([o.signal, stop.signal]);
  const { runtime, stack } = o, name = `${o.id}-app`, generator = `${o.id}-k6`;
  const db = `topic_send_${order}`, sql = stack.bound(db), control = stack.bound('postgres');
  const result: Attempt = { cell, attempt, sampled: false, reasons: [], cleanup: true };
  let cloned = false, appStarted = false, beforeWindow: number | undefined, quiescedAt: number | undefined;
  let generatorClient: ReturnType<typeof client> | undefined, host: ReturnType<typeof cellHost> | undefined;
  const until = async (at: number) => {
    while (at > Date.now()) await sleep(at - Date.now(), undefined, { signal });
  };
  try {
    save('pins', o.verifyPins());
    host = cellHost({ out: o.out, runtime, containers: [[stack.pg, 'server'], [name, 'server'], [generator, 'client']] });
    host.placement(stack.pg, 'server');
    host.sample();
    cloneDatabase(control, db);
    cloned = true;
    sql(disableMaintenance);
    await settleCatalogs(db, runtime.sql, { signal, report: row => save('catalog-settle', row) });
    const clonedFixture = save('fixture', fingerprint(sql, o.seed.data));
    if (clonedFixture.checksum !== o.seed.fingerprint.checksum) throw new Error('Fixture checksum differs from settled template');
    appStarted = true;
    const app = await stack.app(name, db, o.pins[cell.image], cell.image === 'timed');
    host.placement(name, 'server');
    const hook = cell.image === 'timed' ? timing(app.admin, signal) : undefined;
    const dbCpu = cpuFile(runtime.pid(stack.pg));
    const appCpu = cpuFile(runtime.pid(name));
    const take = (at: number) => {
      const dbSample = until(at - 500).then(() => runtime.asyncSQL(db, dbSnapshotSQL,
        `DO $$ BEGIN PERFORM pg_sleep_until(to_timestamp(${at}::double precision / 1000)); END $$;`));
      const cpuSample = until(at).then(() => ({ at: Date.now(), db: usage(dbCpu), app: usage(appCpu) }));
      return Promise.all([dbSample, cpuSample]).then(([raw, cpu]) => ({ cpu, db: json<DbSnapshot>(raw) }));
    };
    const k6 = client(runtime, { app: app.base, cell, root: o.root, dir, fixture: o.fixtureDir, network: stack.network,
      name: generator, labels: o.labels, image: o.pins.k6, signal, verify: () => {
        if (runtime.docker('inspect running k6 image', ['inspect', '--format', '{{.Image}}', generator]) !== o.pins.k6)
          throw new Error('Running k6 image differs from pin');
        host!.placement(generator, 'client');
      } });
    generatorClient = k6;
    await k6.ready();
    await cellWindow({
      signal,
      warm(start, end) { k6.gate(start, end, Number.MAX_SAFE_INTEGER); },
      async quiesce(warmEnd, deadline) {
        while (Date.now() < deadline) {
          const server = await hook?.edge(), now = Date.now(), ledger = k6.refresh();
          const inFlight = ledger.inFlight(now, true);
          // A plain image has no hook. Completed HTTP sends with no transport loss
          // or timeout also establish that its detached workload has finished.
          if (now <= deadline && !inFlight && (server ? !server.active && !server.queued && !server.held : !ledger.sendUnconfirmed(warmEnd))) {
            quiescedAt = now;
            save('quiesce', { warmEnd, now, inFlight, server: server ?? null });
            return;
          }
          await sleep(50, undefined, { signal });
        }
        throw new Error('Send lane did not quiesce within 15 seconds');
      },
      checkpoint() {
        const row = save('checkpoint', checkpoint(control));
        if (!row.ok) throw new Error(row.reason);
      },
      rewarm(edges) {
        save('timeline', edges);
        k6.gate(edges.restart, edges.end, edges.end);
      },
      async arm({ start, end }) {
        if (hook) save('timing-arm', await hook.arm(start, end));
        beforeWindow = start;
      },
      async sample({ start, end }) {
        const startEdge = hook?.boundary('start'), endEdge = hook?.boundary('end');
        // Attach rejection handlers while collectors await the fixed edges.
        const snapshots = Promise.all([startEdge, endEdge]);
        void snapshots.catch(() => {});
        const dbSnapshots = Promise.all([take(start), take(end)]);
        void dbSnapshots.catch(() => {});
        await until(start - 500);
        const row = await o.frequency.measure(order, async () => {
          await until(start);
          result.sampled = true;
          o.sampling();
          await until(end);
        });
        const [[b, a], [opened, closed]] = await Promise.all([dbSnapshots, snapshots]);
        save('frequency', row.evidence);
        result.reasons.push(...row.evidence.reasons);
        save('edges', { opened, closed });
        const drainEdge = hook?.boundary('drain');
        void drainEdge?.catch(() => {});
        return { b, a, opened, closed, drainEdge };
      },
      async finish({ start, end, drain }, { b, a, opened, closed, drainEdge }) {
        const drainRecord = await drainEdge, serverDrain = drainRecord?.edge;
        const boundaries = save('boundaries', boundaryEvidence({ start, end }, { start: b, end: a },
          { start: opened, end: closed, drain: drainRecord }));
        result.reasons.push(...boundaries.reasons);
        if (closed && drainRecord && drainRecord.target_ns - closed.target_ns !== seconds.drain * 1e9)
          result.reasons.push('Server drain boundary does not match the 15-second drain');
        host!.expectStop(generator);
        const traffic = await k6.finish(start, end);
        const ledger = k6.refresh();
        if (ledger.startedBetween(end, drain) !== 0) result.reasons.push('k6 started requests during the drain');
        if (quiescedAt === undefined || ledger.inFlight(quiescedAt, true) !== 0)
          result.reasons.push('k6 send quiesce record contradicts final request ledger');
        const hist = hook ? save('histograms', await hook.snapshot()) : null;
        const histSummary = hist && histogramSummary(hist);
        if (histSummary) result.timing = save('timing-summary', histSummary);
        const dbLog = runtime.logs(15000);
        writeFileSync(resolve(dir, 'postgres.log'), dbLog, { mode: 0o600 });
        save('database-before', b);
        save('database-after', a);
        const delta = save('database-delta', databaseDelta(b.db, a.db, control, dbLog, start, end, db));
        result.reasons.push(...delta.reasons);
        const cpuSeconds = (a.cpu.db - b.cpu.db) / 1e6, appCpuSeconds = (a.cpu.app - b.cpu.app) / 1e6;
        if (!(cpuSeconds > 0) || appCpuSeconds < 0) result.reasons.push('cgroup CPU deltas missing or contradictory');
        const denominator = hist?.slot_ends ?? 0;
        const perSend = (n: number | null) => denominator > 0 && n !== null ? n / denominator : null;
        if (hook && hist && hist.slot_ends === 0 && traffic.lanes.send.accepted > 0)
          result.reasons.push('slot-end denominator missing with accepted sends');
        save('resource-deltas', { cpuSeconds, appCpuSeconds, slotEnds: hist?.slot_ends ?? null, dbCpuPerSend: perSend(cpuSeconds),
          walBytesPerSend: perSend(delta.bytes) });
        const edges = [
          { inFlight: ledger.inFlight(start, true), queued: opened?.edge.queued ?? 0, held: opened?.edge.held ?? 0 },
          { inFlight: ledger.inFlight(end, true), queued: closed?.edge.queued ?? 0, held: closed?.edge.held ?? 0 },
        ] as const;
        if (!hook && ledger.sendUnconfirmed(drain)) result.reasons.push('Plain-image send completion unconfirmed');
        const s = result.sample = { ...traffic.lanes, readRates, channelQueueFull: hist?.channel_queue_full ?? 0,
          serverRejected: hist?.admission_rejected ?? 0, timed201: hist?.timed_201 ?? 0, edges: [...edges],
          drain: { client: ledger.inFlight(drain), tagged: serverDrain?.tagged ?? 0, queued: serverDrain?.queued ?? 0,
            held: serverDrain?.held ?? 0 },
          hookConfirmed: !!opened && !!closed && closed.target_ns - opened.target_ns === seconds.window * 1e9,
          vuCeiling: traffic.vuCeiling, slotP50: histSummary?.slot_hold.p50 ?? null, slotP95: histSummary?.slot_hold.p95 ?? null,
          dbCpuPerSend: perSend(cpuSeconds),
        };
        save('client', { ...traffic, acceptedPerSecond: Object.fromEntries(
          (['send', 'channels', 'topics', 'reader'] as const).map(lane => [lane, s[lane].accepted / seconds.window])) });
        save('window-reconciliation', { edges, serverDrain: drainRecord ?? null, drain: s.drain,
          timed201: hist?.timed_201 ?? null, coverage: hist && s.send.accepted ? hist.timed_201 / s.send.accepted : null,
          channelQueueFull: hist?.channel_queue_full ?? null, clientAdmission503s: admission503s(s.send),
          serverAdmissionRejections: hist?.admission_rejected ?? null, maxQueued: hist?.max_queued ?? null,
          edgeBacklog: cell.rate === 'S1' && edgeBacklog(s), latencyCensored: cell.rate === 'S2',
        });
        result.reasons.push(...validity(cell, s));
      },
    });
  } catch (error) {
    result.reasons.push(stack.redact(error));
    if (beforeWindow !== undefined && Date.now() >= beforeWindow) result.sampled = true;
  } finally {
    const cleanup = (action: () => void) => {
      try { action(); } catch (error) { result.cleanup = false; result.reasons.push(`cleanup unconfirmed: ${stack.redact(error)}`); }
    };
    if (!signal.aborted) host?.sample();
    stop.abort();
    if (generatorClient) cleanup(() => runtime.remove(generator));
    if (appStarted) cleanup(() => runtime.remove(name));
    if (cloned) cleanup(() => { control(`DROP DATABASE ${db};`); });
    if (host) try {
      const evidence = save('host', host.finish());
      result.reasons.push(...evidence.reasons);
    } catch (error) { result.reasons.push(stack.redact(error)); }
    save('result', result);
  }
  return result;
}

export function retrySetup(row: Attempt, interrupted: boolean) {
  return row.attempt === 1 && row.reasons.length > 0 && !row.sampled && row.cleanup && !interrupted;
}
