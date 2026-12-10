import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { bounded } from '../startup-1367-diag/browser-deadline.ts';
import type { browserHost } from './browser-driver.ts';
import { setupPages } from './browser.ts';
import { burstPathProblems } from './burst-path.ts';
import { committedCreates } from './creates.ts';
import type { BlockEvidence, Page, Width } from './evidence.ts';
import { fixture } from './fixture.ts';
import { accessLogs, cpuSeconds, statementDelta, statements } from './server.ts';
import type { Block } from './plan.ts';
import type { Stack } from './stack.ts';
import { writer } from './writer.ts';

const drainMs = 12_000;

export function networkWidths(page: Page): Width[] {
  const points = new Map<string, { at: number; delta: number }[]>();
  for (const read of page.reads) {
    if (read.end === null) continue;
    const key = read.channel ?? 'me';
    const rows = points.get(key) ?? [];
    rows.push({ at: read.at, delta: 1 }, { at: Math.max(read.end, read.at), delta: -1 });
    points.set(key, rows);
  }
  return [...points].map(([key, rows]) => {
    let count = 0, peak = 0;
    for (const { delta } of rows.sort((a, b) => a.at - b.at || a.delta - b.delta)) {
      count += delta;
      peak = Math.max(peak, count);
    }
    return { ...(key !== 'me' && { channel: key }), inFlight: peak, queued: 0 };
  });
}

export async function measureBlock(options: { block: Block; stack: Stack; kit: string; dir: string; owner: string; signal: AbortSignal;
  chromium: Awaited<ReturnType<typeof browserHost>>; guard: () => void; record: (data: object) => void }): Promise<BlockEvidence> {
  const { block, stack, kit, dir, owner, signal, chromium, guard, record } = options;
  const { origin, direct, cgroup } = stack.start();
  signal.throwIfAborted();
  const seeded = await fixture(stack, direct, block);
  const writersPath = join(dir, 'writer-private.json');
  writeFileSync(writersPath, JSON.stringify(seeded.bot), { mode: 0o600, flag: 'wx' });
  const bot = writer(kit, direct, writersPath, signal);
  try {
    await bot.ready();
    record({ writerPlacement: bot.verify(owner) });
    // The writer only opens the fixture at launch.
    rmSync(writersPath);
    const browser = await setupPages(chromium.browser, kit, origin, seeded, block, signal);
    try {
      await chromium.affinity?.('page-setup', block.ordinal);
      guard();
      const baselineStatements = statements(stack.sql);
      const start = Date.now() + 300;
      bot.start(start);
      await delay(Math.max(0, start - Date.now()), undefined, { signal });
      const cpuStart = cpuSeconds(cgroup);
      const monoStart = performance.now();
      const end = start + block.durationMs + drainMs;
      let untilGate = Date.now() + 30_000;
      while (Date.now() < end) {
        await delay(Math.min(end - Date.now(), Math.max(1, untilGate - Date.now())), undefined, { signal });
        if (Date.now() >= untilGate) {
          guard();
          await chromium.affinity?.();
          untilGate += 30_000;
        }
      }
      await bounded(bot.done, AbortSignal.any([signal, AbortSignal.timeout(12_000)]));
      const durationMs = performance.now() - monoStart;
      const cpu = cpuSeconds(cgroup) - cpuStart;
      const sql = statementDelta(baselineStatements, statements(stack.sql));
      await chromium.affinity?.('after-capture', block.ordinal);
      for (const service of ['app', 'db', 'caddy'] as const) stack.verify(service);
      guard();
      const pages = await browser.evidence(start);
      for (const page of pages) page.widths.push(...networkWidths(page));
      const access = accessLogs(stack.accessLog(start - 30_000), pages, start);
      const result = committedCreates(stack.sql, seeded);
      const problems = [...browser.problems, ...access.problems, ...result.problems];
      if (block.cell === 'burst') problems.push(...burstPathProblems(block, start, seeded.open, seeded.burstChannel, result.creates, pages));
      const counted = new Set<number>();
      const sendMs: number[] = [];
      let onSchedule = 0;
      const commits = new Map(result.committed.map(message => [message.client, message]));
      for (const receipt of bot.receipts) {
        const slot = seeded.schedule[receipt.index];
        if (!slot || counted.has(receipt.index)) { problems.push('Duplicate or unexpected writer receipt'); continue; }
        counted.add(receipt.index);
        if (!receipt.message) continue;
        const commit = commits.get(slot.client);
        if (!commit || receipt.message.client !== slot.client || receipt.message.id !== commit.id ||
            !Number.isFinite(receipt.ms) || receipt.ms < 0) { problems.push('Writer ACK does not match committed Create'); continue; }
        if (receipt.on_schedule) onSchedule++;
        sendMs.push(receipt.ms);
      }
      if (counted.size !== seeded.schedule.length) problems.push('Missing native writer receipts');
      record({ sends: bot.receipts, committed: result.committed, org: seeded.org,
        watch: seeded.open, burstChannel: seeded.burstChannel, channels: seeded.channels, pageMembers: seeded.pages.map(page => page.member) });
      return {
        block, start, planned: seeded.schedule.length, onSchedule, sendMs, creates: result.creates, pages,
        crashes: browser.crashes(), problems, gates: { cooldown: true, pinning: true, hostBusy: true },
        server: { cpuSeconds: cpu, durationMs, access: access.access, statements: sql },
      };
    } finally { await browser.close(); }
  } finally {
    try { await bot.close(); }
    finally { rmSync(writersPath, { force: true }); }
  }
}
