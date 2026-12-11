import assert from 'node:assert/strict';
import { test } from 'node:test';
import { monitorBrowser, type Browser } from './browser-driver.ts';

test('an affinity failure remains invalid while verified browser cleanup can release the host claim', async () => {
  const failure = new Error('Chromium CPU placement mismatch');
  let closed = false;
  const browser = { async close() { closed = true; } } as Browser;
  const chromium = monitorBrowser(browser, {
    async verifyAffinity() { throw failure; },
    async close(owned) { await owned.close(); throw failure; },
  });
  await assert.rejects(chromium.affinity('after-launch'), error => error === failure);
  await chromium.close();
  assert.equal(closed, true);
});

test('a real cleanup failure remains unconfirmed after an affinity error', async () => {
  const failure = new Error('Chromium CPU placement mismatch');
  const cleanup = new Error('Chromium close failed');
  const chromium = monitorBrowser({} as Browser, {
    async verifyAffinity() { throw failure; },
    async close() { throw cleanup; },
  });
  await assert.rejects(chromium.affinity('after-launch'), error => error === failure);
  await assert.rejects(chromium.close(), error => error === cleanup);
});
