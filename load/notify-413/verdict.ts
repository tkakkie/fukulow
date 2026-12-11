import { nearestRank } from '../harness-core/nearest-rank.ts';
import type { Access, BlockEvidence, Page } from './evidence.ts';
import { burstIntervalMs, cells, pageSize, plan, slots, type Arm, type Mode } from './plan.ts';
import { delivery } from './loss.ts';
import { routeStatements } from './statement-attribution.ts';

const percentile = (samples: number[], p: number) => nearestRank(samples.sort((a, b) => a - b), p) ?? null;
const limit = (value: number | null, max: number) => value === null || value <= max;
const ratio = (on: number | null, off: number | null, factor: number) => on !== null && off !== null && on <= off * factor;
const max = (samples: number[]) => samples.reduce((n, value) => Math.max(n, value), 0);
const failures = (rows: Access[], code: (status: number) => boolean) => rows.filter(row => code(row.status)).length;

function summarizeArm(blocks: BlockEvidence[], arm: Arm) {
  const selected = blocks.filter(row => row.block.arm === arm);
  const access = selected.flatMap(row => row.server.access);
  const sends = selected.flatMap(row => row.sendMs);
  const metrics = (rows: Access[]) => ({ requests: rows.length, gatedNotifications: rows.reduce((sum, row) => sum + (row.gated ?? 0), 0),
    p95Ms: percentile(rows.map(row => row.ms), .95),
    http5xx: failures(rows, code => code >= 500 && code < 600), http429: failures(rows, code => code === 429) });
  const cpuSeconds = selected.reduce((sum, row) => sum + row.server.cpuSeconds, 0);
  const minutes = selected.reduce((sum, row) => sum + row.server.durationMs, 0) / 60_000;
  return { sendP95: percentile(sends, .95), sendP99: percentile(sends, .99), cpuSeconds,
    cpuPerMinute: minutes > 0 ? cpuSeconds / minutes : null, me: metrics(access.filter(row => !row.channel)),
    events: metrics(access.filter(row => row.channel)), statements: routeStatements(selected.flatMap(row => row.server.statements)) };
}

function pageBounds(page: Page) {
  return {
    me: { inFlight: max(page.widths.filter(row => !row.channel).map(row => row.inFlight)),
      queued: max(page.widths.filter(row => !row.channel).map(row => row.queued)) },
    channels: Object.fromEntries([...new Set([...page.channels, ...page.widths.flatMap(row => row.channel ? [row.channel] : [])])].map(channel => {
      const widths = page.widths.filter(row => row.channel === channel);
      return [channel, { inFlight: max(widths.map(row => row.inFlight)), queued: max(widths.map(row => row.queued)) }];
    })),
  };
}

function readCounts(row: BlockEvidence, page: Page) {
  const events = page.reads.filter(read => read.channel), me = page.reads.filter(read => !read.channel);
  const bursts = Array.from({ length: row.block.bursts }, (_, burst) => {
    const from = row.start + burst * burstIntervalMs;
    const within = (read: { at: number }) => read.at >= from && (burst === row.block.bursts - 1 || read.at < from + burstIntervalMs);
    const eligible = row.creates.filter(create => create.burst === burst && create.sender !== page.id && create.eligible.includes(page.id)).length;
    return { burst, eligible, events: events.filter(within).length, me: me.filter(within).length, eventLimit: Math.ceil(eligible / pageSize) + 1 };
  });
  const eventsByChannel = Object.fromEntries(page.channels.map(channel =>
    [channel, events.filter(read => read.channel === channel).length]));
  return { events: events.length, eventsByChannel, me: me.length, batches: page.batches.filter(batch => batch.dispatched > 0).length, bursts };
}

export function verdict(mode: Mode, blocks: BlockEvidence[], runProblems: string[] = []) {
  const expected = plan(mode);
  const errors = [...runProblems];
  if (blocks.length !== expected.length) errors.push('Missing or extra blocks');
  blocks.forEach((row, i) => {
    const { block } = row;
    const problems = [...row.problems];
    if (JSON.stringify(block) !== JSON.stringify(expected[i])) problems.push('Block differs from the registered sequence');
    if (row.planned !== slots(block).length || row.onSchedule * 100 < row.planned * 99) problems.push('Send rate below 99% or plan count drift');
    if (row.crashes) problems.push('Browser crash');
    if (!row.gates.cooldown || !row.gates.pinning || !row.gates.hostBusy) problems.push('Host gate failed');
    if (row.pages.length !== block.pages || new Set(row.pages.map(page => page.id)).size !== block.pages ||
        row.pages.some(page => new Set(page.channels).size !== block.channels)) problems.push('Page or Channel fixture incomplete');
    if (!Number.isFinite(row.server.cpuSeconds) || row.server.cpuSeconds < 0 || !Number.isFinite(row.server.durationMs) ||
        row.server.durationMs < block.durationMs || row.sendMs.length < row.onSchedule) problems.push('Incomplete server or send evidence');
    errors.push(...problems.map(problem => `${block.cell}/${block.ordinal} ${problem}`));
  });
  if (errors.length) return { status: 'INVALID', criterion5: false, errors, cells: [], blocks: [] };

  const rows = blocks.map(row => ({
    block: row.block, delivery: delivery(row.creates, row.pages, row.block.arm === 'ON'),
    pages: row.pages.map(page => ({ id: page.id, bounds: pageBounds(page), reads: readCounts(row, page) })),
  }));
  const checks = cells.map(cell => {
    const selected = rows.filter(row => row.block.cell === cell);
    const pages = selected.flatMap(row => row.pages);
    const cellBlocks = blocks.filter(row => row.block.cell === cell);
    const off = summarizeArm(cellBlocks, 'OFF');
    const on = summarizeArm(cellBlocks, 'ON');
    const eligible = cellBlocks.some(row => row.block.arm === 'ON' &&
      row.creates.some(create => create.eligible.some(id => id !== create.sender && row.pages.some(page => page.id === id))));
    const omissions = selected.reduce((sum, row) => sum + row.delivery.allowed + row.delivery.loss, 0);
    const bounded = (width: { inFlight: number; queued: number }) => width.inFlight <= 1 && width.queued <= 1;
    const checks = {
      1: pages.every(page => Object.values(page.bounds.channels).every(bounded)),
      2: pages.every(page => page.reads.bursts.every(burst => burst.events <= burst.eventLimit)),
      3: (!eligible || on.events.requests > 0) && ratio(on.sendP95, off.sendP95, 1.05) && ratio(on.sendP99, off.sendP99, 1.10) &&
        [off.events, on.events].every(read => limit(read.p95Ms, 250) && read.http5xx === 0 && read.http429 === 0),
      4: selected.every(row => row.delivery.pass),
      6: (!eligible || on.me.requests > 0) &&
        selected.every(row => row.pages.every(page => bounded(page.bounds.me) && page.reads.bursts.every(burst => burst.me <= 2))) &&
        (['OFF', 'ON'] as const).every(arm => {
          const pageTotals = new Map<string, { me: number; batches: number }>();
          for (const row of selected.filter(row => row.block.arm === arm)) for (const page of row.pages) {
            const count = pageTotals.get(page.id) ?? { me: 0, batches: 0 };
            count.me += page.reads.me;
            count.batches += page.reads.batches;
            pageTotals.set(page.id, count);
          }
          return [...pageTotals.values()].every(count => count.me <= count.batches + 1);
        }) && ratio(on.cpuPerMinute, off.cpuPerMinute, 1.10) &&
        [off.me, on.me].every(read => limit(read.p95Ms, 100) && read.http5xx === 0 && read.http429 === 0),
      7: selected.every(row => row.delivery.loss === 0 && row.delivery.invalidSkip === 0),
    };
    return { cell, checks, off, on, omissions, expectedZeroOmissions: true, zeroOmissions: omissions === 0 };
  });
  return { status: checks.every(row => row.zeroOmissions && Object.values(row.checks).every(Boolean)) ? 'PASS' : 'FAIL',
    criterion5: true, errors, cells: checks, blocks: rows };
}
