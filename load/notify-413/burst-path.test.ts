import assert from 'node:assert/strict';
import { test } from 'node:test';
import { burstPathProblems } from './burst-path.ts';
import type { Create, Page } from './evidence.ts';
import { plan } from './plan.ts';

test('burst validity requires activity and an accepted notification read on the unopened Channel', () => {
  const block = plan('smoke')[3];
  const creates: Create[] = [{ org: 'O', id: 'm', channel: 'burst', seq: 1, sender: 'B', eligible: ['A'], burst: 0 }];
  const burstSocket = { activity: [1], subscribed: false, creates: 0 };
  const page: Page = {
    id: 'A', channels: ['open', 'burst'], burstSocket, notices: [], widths: [], batches: [],
    reads: [{ id: '1', channel: 'burst', notification: true, accepted: true, at: 10, end: 11, status: 200, after: 0, last: 1 }],
  };
  const verify = (sample: Page, open = 'open') => burstPathProblems(block, 0, open, 'burst', creates, [sample]);
  assert.deepEqual(verify(page), []);
  assert.ok(verify(page, 'burst').length);
  assert.ok(verify({ ...page, burstSocket: { ...burstSocket, activity: [] } }).length);
  assert.ok(verify({ ...page, burstSocket: { ...burstSocket, subscribed: true } }).length);
  assert.ok(verify({ ...page, burstSocket: { ...burstSocket, creates: 1 } }).length);
  assert.ok(verify({ ...page, reads: [{ ...page.reads[0], notification: false }] }).length);
  assert.ok(verify({ ...page, reads: [{ ...page.reads[0], accepted: false }] }).length);
  assert.ok(verify({ ...page, reads: [{ ...page.reads[0], last: 0 }] }).length);
});
