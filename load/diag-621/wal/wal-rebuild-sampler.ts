import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { withSession } from '../../search-engines/d3r/session.ts';

const intervalMs = 250, maxGapMs = 2000;
const query = `WITH target AS (
    SELECT 'public.message_search_terms'::regclass AS rel,
      (SELECT oid FROM pg_database WHERE datname = current_database()) AS db
  ), progress AS MATERIALIZED (
    SELECT coalesce(json_agg(p), '[]') AS rows FROM pg_stat_progress_create_index p, target t
    WHERE p.relid = t.rel AND p.datid = t.db
  ), locks AS MATERIALIZED (
    SELECT coalesce(json_agg(json_build_object('pid', l.pid, 'mode', l.mode)), '[]') AS rows
    FROM pg_locks l, target t WHERE l.locktype = 'relation' AND l.relation = t.rel AND l.database = t.db
      AND l.granted AND l.pid IS NOT NULL
  )
  SELECT json_build_object('epochMs', extract(epoch FROM statement_timestamp()) * 1000,
    'progress', progress.rows, 'locks', locks.rows,
    'queryMs', extract(epoch FROM clock_timestamp() - statement_timestamp()) * 1000)
  FROM progress CROSS JOIN locks;`;

export type RebuildSample = { epochMs: number; queryMs: number;
  progress: { pid: number; phase: string; workers_planned?: number; workers_launched?: number }[];
  locks: { pid: number; mode: string }[] };

export async function startRebuildSampler(container: string, db: string, path: string, session = withSession) {
  const samples: RebuildSample[] = [];
  let stopping = false, failure: string | undefined;
  let resolveReady!: () => void;
  const ready = new Promise<void>(resolve => { resolveReady = resolve; });
  const finished = session(container, db, false, async sql => {
    await sql("SET statement_timeout = '1s'; SET lock_timeout = '50ms';");
    for (;;) {
      const finalSample = stopping;
      const started = performance.now();
      samples.push(JSON.parse(await sql(query)));
      resolveReady();
      if (finalSample) break;
      await delay(Math.max(0, intervalMs - (performance.now() - started)));
    }
  }).catch(error => {
    failure = `INVALID rebuild sampler session failed: ${error instanceof Error ? error.message : String(error)}`;
  }).finally(resolveReady);
  await ready;
  return {
    startupFailure: failure,
    async stop() {
      stopping = true;
      await finished;
      // Keep sample-file I/O outside the measured window.
      try {
        if (samples.length) writeFileSync(path, samples.map(sample => JSON.stringify(sample)).join('\n') + '\n', { flag: 'wx' });
      } catch {
        return 'INVALID could not write rebuild sampler output';
      }
      return failure;
    },
  };
}

type Boundaries = { startMs: number; endMs: number; pid: number };
const expectedPhases = ['initializing', 'building index: initializing', 'building index: scanning table',
  'building index: sorting live tuples', 'building index: loading tuples in tree'];

function bounds<T extends { epochMs: number }>(samples: T[], matches: (sample: T) => boolean, window: Boundaries) {
  const first = samples.findIndex(matches);
  if (first === -1) return undefined;
  const last = samples.findLastIndex(matches);
  const firstSampleMs = samples[first].epochMs, lastSampleMs = samples[last].epochMs;
  return { firstSampleMs, lastSampleMs, lowerMs: lastSampleMs - firstSampleMs,
    upperMs: (samples[last + 1]?.epochMs ?? window.endMs) - (samples[first - 1]?.epochMs ?? window.startMs) };
}

export function summarizeRebuildSamples(path: string, window: Boundaries) {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8').trim();
  } catch (error) {
    return { failure: (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? 'INVALID missing rebuild sampler output' : 'INVALID unreadable rebuild sampler output' };
  }
  if (!raw) return { failure: 'INVALID empty rebuild sampler output' };
  let samples: RebuildSample[];
  try {
    samples = raw.split('\n').map(line => JSON.parse(line));
    if (samples.some(s => !Number.isFinite(s.epochMs) || !Number.isFinite(s.queryMs) || s.queryMs < 0 ||
      !s.progress.every(p => Number.isSafeInteger(p.pid) && typeof p.phase === 'string') ||
      !s.locks.every(lock => Number.isSafeInteger(lock.pid) && typeof lock.mode === 'string')))
      throw new Error('Malformed sample');
  } catch {
    return { failure: 'INVALID malformed rebuild sampler output' };
  }
  const { startMs, endMs, pid } = window;
  if (samples[0].epochMs >= startMs) return { failure: 'INVALID first rebuild sample is not before the start marker' };
  if (samples.at(-1)!.epochMs <= endMs) return { failure: 'INVALID last rebuild sample is not after the end marker' };
  for (let i = 1; i < samples.length; i++) {
    const gapMs = samples[i].epochMs - samples[i - 1].epochMs;
    if (gapMs <= 0) return { failure: 'INVALID rebuild sample timestamps are not increasing' };
    if (gapMs > maxGapMs) return { failure: `INVALID rebuild sampler gap of ${gapMs} ms exceeds ${maxGapMs} ms` };
  }
  const inBuild = samples.filter(s => s.epochMs >= startMs && s.epochMs <= endMs).map(s => ({
    epochMs: s.epochMs, progress: s.progress.find(p => p.pid === pid),
    modes: s.locks.filter(lock => lock.pid === pid).map(lock => lock.mode),
  }));
  if (endMs - startMs > maxGapMs && !inBuild.some(s => s.progress || s.modes.length))
    return { failure: 'INVALID no sample shows the rebuild backend' };

  const observed = inBuild.flatMap(s => s.progress ? [s.progress] : []);
  const phaseNames = new Set([...expectedPhases, ...observed.map(p => p.phase)]);
  const phases = Object.fromEntries([...phaseNames].map(phase => [
    phase, bounds(inBuild, s => s.progress?.phase === phase, window) ?? 'unobserved (shorter than the sampling interval)',
  ]));
  const modes = new Set(inBuild.flatMap(s => s.modes));
  const locks = Object.fromEntries([...modes].map(mode => [mode, bounds(inBuild, s => s.modes.includes(mode), window)]));
  return { phases, locks, sampleCount: samples.length, intervalMs,
    instrumentQueryMs: samples.reduce((sum, s) => sum + s.queryMs, 0),
    workersPlanned: observed.find(s => s.workers_planned != null)?.workers_planned,
    workersLaunched: observed.find(s => s.workers_launched != null)?.workers_launched };
}
