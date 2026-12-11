import { appendFile, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { sha256 } from '../harness-core/sealed-jsonl.ts';
import { counterDelta, failureReason, readContainerSwap, readHostSwap, swapContainer } from './swap-readings.ts';
import { waitUntil } from './wait-until.ts';

type Block = {round: number; block: string; section: 'workload' | 'correctness'; diagnostic: boolean; operation?: string};
type Containers = {app: string; db: string};
type Save = (row: object) => Promise<void>;

export async function openSwapLog(out: string) {
  const path = join(out, 'swap.jsonl');
  let error: string | undefined;
  try { await writeFile(path, '', {flag: 'wx'}); }
  catch (cause) { error = failureReason(cause); }
  return {
    async save(row: object) {
      if (error !== undefined) return;
      try { await appendFile(path, JSON.stringify(row) + '\n'); }
      catch (cause) { error = failureReason(cause); }
    },
    async seal() {
      if (error !== undefined) return {swapSha256: null, swapError: error};
      try { return {swapSha256: sha256(await readFile(path))}; }
      catch (cause) { return {swapSha256: null, swapError: failureReason(cause)}; }
    },
  };
}

export async function startSwapBlock(block: Block, every: number, containers: Containers, native: boolean,
  signal: AbortSignal, save: Save, sources = {swapContainer, readHostSwap, readContainerSwap}) {
  const started = performance.now();
  const targets = Promise.all([containers.app, containers.db].map(async container =>
    sources.swapContainer(container, native, signal)));
  let previous: {host: Awaited<ReturnType<typeof readHostSwap>>; app: Awaited<ReturnType<typeof readContainerSwap>>;
    db: Awaited<ReturnType<typeof readContainerSwap>>} | undefined;

  function warn(phase: string, cause: unknown) {
    try { console.warn(`Swap recording failed in round ${block.round}, ${block.block} (${block.section}, ${phase})`, cause); }
    catch { /* A logging failure must also stay out of the workload. */ }
  }

  async function sample(phase: 'start' | 'periodic' | 'end', scheduled: number, started?: number) {
    try {
      started ??= performance.now();
      // Convert synchronous source throws to rejections before joining the reads.
      const [host, [app, db]] = await Promise.all([(async () => sources.readHostSwap())(), targets.then(ids =>
        Promise.all(ids.map(async id => sources.readContainerSwap(id))))]);
      const readings = {
        host: {...host, pswpinDeltaPages: counterDelta(host.pswpin, previous?.host.pswpin),
          pswpoutDeltaPages: counterDelta(host.pswpout, previous?.host.pswpout)},
        app: {...app, pgmajfaultDelta: counterDelta(app.pgmajfault, previous?.app.pgmajfault)},
        db: {...db, pgmajfaultDelta: counterDelta(db.pgmajfault, previous?.db.pgmajfault)},
      };
      previous = {host, app, db};
      // Match the process tick clock and keep the duration of the reads separate from log I/O.
      const finished = performance.now();
      await save({label: 'RECORD ONLY', ...block, phase, scheduled, started, finished,
        atMs: performance.timeOrigin + started, collectorMs: finished - started, ...readings});
    } catch (cause) {
      warn(phase, cause);
    }
  }

  await sample('start', started, started);
  const stop = new AbortController();
  const tickSignal = AbortSignal.any([signal, stop.signal]);
  const periodic = (async () => {
    try {
      for (let scheduled = started + every; !tickSignal.aborted; scheduled += every) {
        // Skip overdue intervals rather than stacking concurrent reads.
        scheduled += Math.max(0, Math.floor((performance.now() - scheduled) / every)) * every;
        await waitUntil(scheduled, tickSignal);
        if (!tickSignal.aborted) await sample('periodic', scheduled);
      }
    } catch (cause) {
      if (!tickSignal.aborted) warn('periodic loop', cause);
    }
  })();
  return async function endSwap() {
    try {
      const scheduled = performance.now();
      stop.abort();
      await periodic;
      await sample('end', scheduled);
    } catch (cause) {
      warn('end', cause);
    }
  };
}
