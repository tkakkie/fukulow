import type { Create, Page } from './evidence.ts';
import { pageSize } from './plan.ts';

export function delivery(creates: Create[], pages: Page[], enabled: boolean) {
  const expected = new Map(creates.map(create => [JSON.stringify([create.org, create.channel, create.seq]), create]));
  let wrong = 0, duplicate = 0, loss = 0, allowed = 0, invalidSkip = 0;
  for (const page of pages) {
    const shown = new Set<Create>();
    const skips = new Map<string, { last: number; floor: number }[]>();
    for (const read of page.reads) {
      if (!read.skipped) continue;
      if (read.hasMore !== true || read.events !== pageSize || !read.channel || read.last === undefined ||
          read.floor == null || !(read.skipped.last >= read.last && read.skipped.floor <= read.floor &&
          read.skipped.floor > read.skipped.last)) {
        invalidSkip++;
        continue;
      }
      const ranges = skips.get(read.channel) ?? [];
      ranges.push(read.skipped);
      skips.set(read.channel, ranges);
    }
    for (const notice of page.notices) {
      const create = expected.get(notice.tag ?? '');
      if (!enabled || !create || !create.eligible.includes(page.id) || create.sender === page.id ||
          notice.data?.organizationId !== create.org || notice.data.channelId !== create.channel || notice.data.messageId !== create.id) {
        wrong++;
      } else if (shown.has(create)) duplicate++;
      else shown.add(create);
    }
    if (!enabled) continue;
    for (const create of creates) {
      if (!create.eligible.includes(page.id) || create.sender === page.id || shown.has(create)) continue;
      if (skips.get(create.channel)?.some(range => range.last < create.seq && create.seq <= range.floor)) allowed++;
      else loss++;
    }
  }
  return { wrong, duplicate, loss, allowed, invalidSkip, pass: wrong + duplicate + loss + invalidSkip === 0 };
}
