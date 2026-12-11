import type { Create, Page } from './evidence.ts';
import { burstIntervalMs, type Block } from './plan.ts';

export function burstPathProblems(block: Block, start: number, open: string, channel: string | undefined, creates: Create[], pages: Page[]) {
  if (!channel || channel === open || creates.some(create => create.channel !== channel) ||
      pages.some(page => !page.channels.includes(channel))) {
    return ['Burst fixture must target a single shared unopened Channel'];
  }
  const problems: string[] = [];
  // Distinguish a bypass of the measured path from missing Creates on that path, which delivery scores.
  for (const page of pages) {
    if (!page.burstSocket || page.burstSocket.subscribed || page.burstSocket.creates !== 0) {
      problems.push(`Page ${page.id} lacks proof that the burst Channel stayed off the WebSocket subscription path`);
      continue;
    }
    const reads = page.reads.filter(read => read.channel === channel);
    if (reads.some(read => read.notification !== true)) {
      problems.push(`Page ${page.id} read burst events outside the notification controller`);
    }
    if (block.arm === 'OFF') continue;
    for (let burst = 0; burst < block.bursts; burst++) {
      const eligible = creates.filter(create => create.burst === burst && create.eligible.includes(page.id));
      const sequences = new Set(eligible.map(create => create.seq));
      const from = start + burst * burstIntervalMs;
      const accepted = reads.filter(read => read.notification && read.accepted && read.status === 200 &&
        read.at >= from && (burst === block.bursts - 1 || read.at < from + burstIntervalMs));
      if (!page.burstSocket.activity.some(seq => sequences.has(seq)) || !accepted.some(read =>
        eligible.some(create => read.after !== undefined && read.last !== undefined && read.after < create.seq && create.seq <= read.last))) {
        problems.push(`Page ${page.id} burst ${burst + 1} lacks activity and accepted notification /events evidence`);
      }
    }
  }
  return problems;
}
