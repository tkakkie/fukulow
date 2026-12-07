import { isDeepStrictEqual } from 'node:util';
import { nearestRank } from '../../harness-core/nearest-rank.ts';
import { batches, caches, classification, clients, histories, limits, primary, walCells } from './config.ts';
import { exactIds, type Exact } from './exactness.ts';
import type { Sample } from './search.ts';
import { traffic, type Wal } from './wal.ts';
import { cellId, cells, windowId, type Verification, type Window } from './workload.ts';

export type RunData = { exact: Exact[]; verified: Verification[]; windows: Window[]; wal: Wal[]; cancelledChecks: string[] };
const natural = (x: number) => Number.isSafeInteger(x) && x >= 0;
const finite = (x: number) => Number.isFinite(x) && x >= 0;
const sampleValid = (s: Sample) => finite(s.ms) && (s.status === 'cancelled'
  ? s.error.includes('SQLSTATE 57014')
  : s.status === 'ok' && natural(s.buffers?.hit) && natural(s.buffers?.read) &&
    finite(s.explain?.['Execution Time']) && finite(s.explain?.['Planning Time']));

function sameKeys(actual: string[], expected: string[]) {
  return isDeepStrictEqual(actual.toSorted(), expected.toSorted());
}

function validWal(row: Wal) {
  const cell = walCells.find(c => c.id === row.id);
  if (!cell) return false;
  const workload = traffic(cell, false);
  return row.sends === workload.reduce((sum, ch) => sum + ch.sends, 0) &&
    row.sealedMessages === row.sends && row.pending === 0 && row.inline === true &&
    row.lowTraffic === workload.filter(ch => ch.sends * (cell.body === 'short' ? 17 : 16_000) < primary.blockBytes).length &&
    [row.messageWal, row.normalWal, row.forcedWal, row.drainWal, row.relationBytes, row.filterBytes, row.maxFilterBytes, row.maxBodyBytes,
      row.cappedBlocks, row.normalBlocks, row.forcedFull, row.drainedPartial, row.lagging, row.pendingAfterNormal, row.lowTraffic].every(natural) &&
    row.maxFilterBytes > 0 && row.maxFilterBytes <= primary.maxFilterBytes &&
    row.maxBodyBytes > 0 && row.maxBodyBytes <= primary.blockBytes &&
    row.messageWal > 0 && row.forcedWal > 0 && row.drainWal > 0 && row.drainedPartial >= row.lowTraffic && row.forcedFull > 0 &&
    row.lagging === workload[0].sends && row.pendingAfterNormal >= row.lagging && row.pendingAfterNormal <= row.sends &&
    row.searchWalPerSend === (row.normalWal + row.forcedWal + row.drainWal) / row.sends &&
    row.searchBytesPerSend === row.relationBytes / row.sends && row.messageWalPerSend === row.messageWal / row.sends;
}

export function judge(data: RunData, complete: boolean, recorded: boolean) {
  const invalid: string[] = [];
  const abandon = data.cancelledChecks.map(stage => `Prototype page cancelled during ${stage}`);
  if (!complete) invalid.push('Run ended before setup, sampling, and cleanup completed');
  const expectedCells = histories.flatMap(cells);
  const expectedWindows = expectedCells.flatMap(cell => caches.flatMap(cache =>
    (cell.history === 1 ? ['block', 'production'] : ['block']).map(engine => [engine, cellId(cell), cache].join('/'))));

  if (recorded) {
    if (!sameKeys(data.exact.map(check => check.id), exactIds)) invalid.push('Incomplete bounded exactness inventory');
    if (!sameKeys(data.verified.map(cellId), expectedCells.map(cellId))) invalid.push('Incomplete history exactness inventory');
    if (!sameKeys(data.windows.map(windowId), expectedWindows)) invalid.push('Incomplete timing inventory');
    if (!sameKeys(data.wal.map(w => w.id), walCells.map(c => c.id))) invalid.push('Incomplete WAL inventory');
  }
  for (const check of data.exact) {
    if (check.passed === false) abandon.push(`Exactness: ${check.id}`);
    else if (check.passed !== true) invalid.push(`Invalid exactness: ${check.id}`);
  }
  for (const v of data.verified) {
    const id = cellId(v);
    if (!v.actual?.rows || !v.expected?.rows || !Array.isArray(v.actual.rows) || !Array.isArray(v.expected.rows) ||
      typeof v.passed !== 'boolean') {
      invalid.push(`Invalid oracle record: ${id}`);
      continue;
    }
    if (!v.passed || !isDeepStrictEqual(v.actual.rows, v.expected.rows)) abandon.push(`Oracle mismatch: ${id}`);
    const { checked, positive, dirty, rechecked } = v.actual.work ?? {};
    if ((recorded && v.classified !== true) || !natural(checked) || !natural(positive) ||
        !natural(dirty) || !natural(rechecked) || positive + dirty > checked ||
        !natural(v.expected.count) || v.expected.rows.length !== Math.min(21, v.expected.count))
      invalid.push(`Invalid class census or search counters: ${id}`);
  }
  const timing = data.windows.map(window => {
    const id = windowId(window);
    const samples = window.batches.flatMap(b => b.samples);
    const all = [...window.primer, ...samples];
    if (window.batches.length !== (recorded ? batches : 1) ||
        window.primer.length !== (window.cache === 'warm' ? clients : 0) ||
        window.batches.some(batch => batch.samples.length !== clients || (recorded && window.cache === 'cold' &&
          !(batch.cold?.restarted === true && batch.cold.dropped === true &&
            typeof batch.cold.postmaster === 'string' && Number.isFinite(Date.parse(batch.cold.postmaster))))) ||
        !all.every(sampleValid)) invalid.push(`Invalid timing batch: ${id}`);
    const successful = samples.filter(sample => sample.status === 'ok' && sampleValid(sample));
    const p95 = successful.length === samples.length
      ? nearestRank(successful.map(s => s.ms).sort((a, b) => a - b), .95) ?? null : null;
    if (window.engine === 'block') {
      if (all.some(s => sampleValid(s) && (s.status === 'cancelled' || s.ms > limits.maximumMs)))
        abandon.push(`Cancelled or exceeded ${limits.maximumMs} ms: ${id}`);
      if (window.history === 1 && p95 !== null && p95 > limits.w1P95Ms)
        abandon.push(`p95 exceeded ${limits.w1P95Ms} ms: ${id}`);
    }
    return { id, samples: samples.length, p95, cancelled: all.filter(s => s.status === 'cancelled').length };
  });
  for (const row of data.wal) {
    if (recorded && !validWal(row)) invalid.push(`Invalid WAL: ${row.id}`);
    else if (row.id.startsWith('short/') && row.searchWalPerSend > limits.shortWalBytes)
      abandon.push(`Search WAL exceeded ${limits.shortWalBytes} B per short Send: ${row.id}`);
  }
  return { classification, evidence: false, adoption: false,
    verdict: !recorded ? 'UNJUDGED' : abandon.length ? 'ABANDON' : invalid.length ? 'INVALID' : 'CONTINUE DIAGNOSIS',
    invalid, abandon, timing };
}
