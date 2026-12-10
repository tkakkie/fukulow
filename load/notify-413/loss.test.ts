import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { browserSpy, type Spy } from './browser-spy.ts';
import type { Create } from './evidence.ts';
import { delivery } from './loss.ts';

async function observedPage(beforeSkip: number, skipThrough: number, floor: number) {
  const sandbox = {
    document: {}, Notification: class { static requestPermission() {} },
    location: new URL('https://example.invalid'), URL, EventTarget, Headers, Request, performance,
    fetch: async (_path: string) => new Response(JSON.stringify({
      events: Array.from({ length: 50 }, (_, i) => ({ seq: i + 1 })), has_more: true,
    })),
  };
  const spy: Spy = runInNewContext(`(${browserSpy.toString()})(0)`, sandbox);
  const response = await sandbox.fetch('/api/v1/orgs/O/channels/C/events?after_seq=0');
  const id = spy.notificationRead('C');
  await response.json();
  spy.accepted(id, floor, beforeSkip, skipThrough);
  const { reads } = spy.snapshot();
  return { id: 'A', channels: ['C'], reads, widths: [], notices: [], batches: [] };
}

function creates(seqs: number[]): Create[] {
  return seqs.map(seq => ({ org: 'O', channel: 'C', id: String(seq), seq, sender: 'B', eligible: ['A'] }));
}

test('a floor advanced through already observed seq 81 only excuses the tail through seq 80', async () => {
  const page = await observedPage(50, 80, 81);
  assert.equal(page.reads[0].floor, 81);
  assert.equal(page.reads[0].skipped?.floor, 80);
  assert.deepEqual(delivery(creates([80, 81]), [page], true),
    { wrong: 0, duplicate: 0, loss: 1, allowed: 1, invalidSkip: 0, pass: false });
});

test('already observed seqs 51 through 60 are outside the actual skipped tail', async () => {
  const page = await observedPage(60, 80, 80);
  assert.equal(page.reads[0].last, 50);
  assert.equal(page.reads[0].skipped?.last, 60);
  assert.deepEqual(delivery(creates([...Array.from({ length: 10 }, (_, i) => i + 51), 61]), [page], true),
    { wrong: 0, duplicate: 0, loss: 10, allowed: 1, invalidSkip: 0, pass: false });
});

test('no skip is recorded if the floor already covers skipThrough', async () => {
  const page = await observedPage(81, 80, 81);
  assert.equal(page.reads[0].skipped, undefined);
});

test('loss classification rejects skips outside the accepted read bounds', async () => {
  const page = await observedPage(60, 80, 81);
  const read = page.reads[0];
  for (const invalid of [
    { ...read, skipped: { last: 49, floor: 80 } },
    { ...read, skipped: { last: 60, floor: 82 } },
    { ...read, events: 49 },
    { ...read, hasMore: false },
  ]) {
    const result = delivery(creates([70]), [{ ...page, reads: [invalid] }], true);
    assert.equal(result.invalidSkip, 1);
    assert.equal(result.allowed, 0);
    assert.equal(result.loss, 1);
  }
});
