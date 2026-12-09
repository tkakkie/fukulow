import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import type { CpuSample } from '../../search-m1-results.ts';
import { save } from '../bench.ts';
import { sampleContainerCpu } from './container-cpu.ts';
import { dropContext } from './drop-context.ts';
import { db, full, modelLabel, sampleSeconds } from './design.ts';
import { eventLoopDelay } from './event-loop-delay.ts';
import { interval, lsnBytes, sampleWindow, tick, type Tick, type Window } from './sampler.ts';
import { rawSendPoints, readSendSeries, removeRawSendPoints, sendSeriesFile } from './send-series.ts';
import { send, sendEvidence, type SendEvidence } from './send.ts';
import { lanePlacement, maintenanceSql, type Images, type Names } from './cluster.ts';
import type { Options } from './options.ts';
import { sampleDiagnostics } from './pg-diagnostics.ts';
import { withSession } from './session.ts';

function recorder(dir: string, label: Window) {
  const samples: Tick[] = [];
  const intervals: ReturnType<typeof interval>[] = [];
  const record = (point: Tick) => {
    if (samples.length) intervals.push(interval(label, samples.at(-1)!.sample, point.sample));
    samples.push(point);
    save(`${dir}/${label.toLowerCase().replaceAll(' ', '-')}-samples.json`, {label, samples, intervals});
  };
  return {record, samples, intervals};
}
export type WindowEvidence = Omit<ReturnType<typeof recorder>, 'record'> & {
  diagnostics?: Awaited<ReturnType<typeof sampleDiagnostics>>;
};

export async function monitor(container: string, args: Options, label: Window, seconds: number,
  work: (start: number, signal: AbortSignal) => Promise<void>): Promise<WindowEvidence> {
  const {record, samples, intervals} = recorder(args.out, label);
  if (args.mode === 'smoke') {
    await work(0, new AbortController().signal);
    return {samples, intervals};
  }
  let diagnostics: WindowEvidence['diagnostics'];
  await withSession(container, db, false, `${label} sampling`, async sql => {
    record(await tick(sql, 0));
    const start = performance.now();
    const stop = new AbortController();
    const loop = label === modelLabel ? eventLoopDelay(start, seconds) : undefined;
    const diagnostic = label === modelLabel ?
      sampleDiagnostics(container, `${args.out}/w2-pg-diagnostics.jsonl`, seconds, start, stop.signal) : undefined;
    const tasks = [sampleWindow(seconds, start, async second => record(await tick(sql, second)), stop.signal),
      work(start, stop.signal)];
    try { await Promise.all(tasks); }
    finally {
      loop?.stop();
      stop.abort();
      await Promise.allSettled(tasks);
      diagnostics = await diagnostic;
      await loop?.save(args.out, 'w2');
    }
  });
  return {samples, intervals, diagnostics};
}

export async function sends(resources: Names, images: Images, args: Options, bodyHash: string, sendIds: string[],
  place = lanePlacement) {
  const {record, samples, intervals} = recorder(args.out, 'W1');
  let diagnostics: WindowEvidence['diagnostics'];
  const result = await withSession<SendEvidence>(resources.client, db, false, 'W1 sampling', async sql => {
    const smoke = args.mode === 'smoke';
    const stop = new AbortController();
    const abort = (error: unknown) => stop.abort(error);
    let preparedMs: number | undefined;
    let start: number | undefined;
    let endMs: number | undefined;
    let sampling: Promise<void> | undefined;
    const stopDiagnostic = new AbortController();
    let diagnostic: ReturnType<typeof sampleDiagnostics> | undefined;
    let loop: ReturnType<typeof eventLoopDelay> | undefined;
    const cpuSamples: CpuSample[] = [];
    let stopCpu: ReturnType<typeof sampleContainerCpu> | undefined;
    let baseline: Promise<Tick> | undefined;
    let end: Promise<Tick> | undefined;
    const log = send(resources, images, args, sendIds, mark => {
      if (mark === 'ended') {
        stopDiagnostic.abort();
        void stopCpu?.();
        const ended = {wallMs: Date.now(), monotonicMs: performance.now()};
        loop?.stop(ended.monotonicMs);
        endMs = ended.wallMs;
        try { save(`${args.out}/w1-send-end.json`, ended); }
        catch (error) { abort(error); }
      }
      if (smoke) return;
      if (mark === 'prepared') {
        preparedMs = Date.now();
        baseline = tick(sql, 0, 'W1').then(point => {
          save(`${args.out}/w1-k6-placement.json`, place(resources.k6, 'client'));
          return point;
        });
        void baseline.catch(abort);
      } else if (mark === 'started') {
        start = Date.now();
        const clock = performance.now();
        loop = eventLoopDelay(clock, full.sendSeconds);
        diagnostic = sampleDiagnostics(resources.client, `${args.out}/w1-pg-diagnostics.jsonl`,
          full.sendSeconds, clock, stopDiagnostic.signal);
        stopCpu = sampleContainerCpu(resources.app, resources.server, cpuSamples);
        sampling = (async () => {
          assert.ok(baseline, 'W1 preparation marker is missing');
          record(await baseline);
          await sampleWindow(full.sendSeconds, clock, async second => record(await tick(sql, second, 'W1')), stop.signal);
        })();
        void sampling.catch(abort);
      } else {
        end = (async () => {
          assert.ok(sampling, 'W1 workload start marker is missing');
          await sampling;
          const point = await tick(sql, full.sendSeconds, 'W1');
          save(`${args.out}/w1-end-sample.json`, point);
          return point;
        })();
        void end.catch(abort);
      }
    }, stop.signal);
    try {
      const raw = await log;
      if (smoke) return sendEvidence(args.out, raw, bodyHash, undefined, [], []);
      assert.ok(baseline && sampling && end && start !== undefined, 'W1 boundaries are missing');
      const [before, after] = await Promise.all([baseline, end]);
      const boundaries = [before, after].map(({startedMs, completedMs, sample}) => {
        return {startedMs, completedMs, walBytes: Number(lsnBytes(sample.lsn)), dbBytes: sample.dbBytes};
      });
      const evidence = sendEvidence(args.out, raw, bodyHash, start, boundaries, cpuSamples);
      const series = await readSendSeries(`${args.out}/${rawSendPoints}`,
        {preparedMs: preparedMs ?? start, startMs: start, endMs: endMs ?? start});
      const telemetry = dropContext(series, evidence.step!.totals.droppedIterations, cpuSamples, [...samples, after]);
      try {
        writeFileSync(`${args.out}/${sendSeriesFile}`, JSON.stringify({...series, cpu: cpuSamples}) + '\n', {mode: 0o600});
      } catch {
        return {...evidence, dropTelemetry: {...telemetry, artifact: null, writeError: 'could not save W1 series'}};
      }
      return {...evidence, dropTelemetry: telemetry};
    } finally {
      loop?.stop();
      stop.abort();
      stopDiagnostic.abort();
      diagnostics = await diagnostic;
      await Promise.allSettled([baseline, sampling, end, stopCpu?.()]);
      await loop?.save(args.out, 'w1');
      if (!smoke) removeRawSendPoints(args.out);
    }
  });
  return {result, window: {samples, intervals, diagnostics}};
}

export async function idle(start: number, signal: AbortSignal) {
  await delay(Math.max(1, start + full.idleSeconds * 1000 - performance.now()), undefined, {signal});
}

export async function maintenance(container: string, args: Options, label: 'W3 VACUUM' | 'W3 REINDEX', text: string) {
  const {record, samples, intervals} = recorder(args.out, label);
  return withSession(container, db, false, `${label} sampling`, async sql => {
    record(await tick(sql, 0));
    const start = performance.now();
    const stop = new AbortController();
    const sampling = sampleWindow(Infinity, start, async second => record(await tick(sql, second)), stop.signal);
    const work = maintenanceSql(container, text, stop.signal);
    let finished: number;
    try {
      await Promise.race([sampling, work]);
      finished = performance.now();
    } finally {
      stop.abort();
      await Promise.allSettled([work, sampling]);
    }
    const seconds = (finished - start) / 1000;
    // A boundary passed just before the work ended can lose its timer to the abort; take it now (startedMs shows when).
    while (samples.length < 1 + Math.floor(seconds / sampleSeconds)) record(await tick(sql, samples.length * sampleSeconds));
    assert.ok(samples.length >= 1 + Math.floor(seconds / sampleSeconds), `Missing 5-minute evidence for ${label}`);
    return {samples, intervals, seconds};
  });
}
