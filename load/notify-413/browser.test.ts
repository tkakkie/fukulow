import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import type { Browser } from './browser-driver.ts';
import type { Spy } from './browser-spy.ts';
import { setupPages } from './browser.ts';
import type { PageSetupFailure } from './evidence.ts';
import type { Fixture } from './fixture.ts';
import { plan, type Arm } from './plan.ts';

const origin = 'https://localhost:4443';
const fixture: Fixture = {
  org: 'org', open: 'open', burstChannel: undefined, channels: ['open', 'dm'],
  pages: [{ member: 'member', email: 'member@example.invalid', password: 'fixture', channels: ['open', 'dm'] }],
  schedule: [], bot: { organization: 'org', generation: 'generation', lanes: [] },
};
type Snapshot = ReturnType<Spy['snapshot']>;
const snapshot = (state: Partial<Snapshot> = {}): Snapshot => ({
  reads: [], notices: [], widths: [], baselines: [], batches: [], errors: [], hidden: true, granted: false, ...state,
});
const baselines: Snapshot['baselines'] = fixture.channels.map(channel => [channel, { floor: 0, read: 0 }]);

function setup(t: TestContext, arm: Arm, observe: () => Snapshot, subscribed = true) {
  const kit = mkdtempSync(join(tmpdir(), 'notify413-browser-'));
  t.after(() => rmSync(kit, { recursive: true, force: true }));
  mkdirSync(join(kit, 'observer'));
  writeFileSync(join(kit, 'observer/index.html'), '<html></html>');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const failures: PageSetupFailure[] = [];
  const grant = t.mock.fn(async (_permissions: string[], _options: { origin: string }) => {});
  let checked = false;
  const toggle = {
    click: async () => { checked = true; },
    isChecked: async () => checked,
    and: () => toggle,
    waitFor: async () => {},
    getByRole: () => toggle,
  };
  const button = { ...toggle, click: async () => {} };
  const dialog = { ...button, getByRole: (role: string) => role === 'checkbox' ? toggle : button };
  const socket = {
    url: () => origin.replace('https:', 'wss:') + '/api/v1/orgs/org/ws',
    on(_event: string, listener: (frame: { payload: string }) => void) {
      listener({ payload: JSON.stringify({ type: 'activity_ready' }) });
      listener({ payload: JSON.stringify({ type: 'subscribed', channel_id: subscribed ? 'open' : 'dm' }) });
    },
  };
  const browser: Browser = {
    async newContext() {
      const response = { ok: () => true, status: () => 200, json: async () => ({ member: { id: 'member', role: 'member' } }) };
      return {
        request: { post: async () => response, get: async () => response },
        grantPermissions: grant, addInitScript: async () => {}, route: async () => {}, close: async () => {},
        async newPage() {
          return { goto: async () => {}, getByRole: role => role === 'dialog' ? dialog : button, locator: () => toggle,
            evaluate: async <T>() => observe() as T,
            on(event, listener) {
              if (event === 'websocket') (listener as (ws: typeof socket) => void)(socket);
            } };
        },
      };
    },
    on() {}, off() {}, version: () => 'test', close: async () => {},
  };
  const pages = setupPages(browser, kit, origin, fixture, { ...plan('smoke')[0], arm }, new AbortController().signal,
    failure => failures.push(failure));
  return { pages, failures, grant };
}

async function advanceSetup(t: TestContext, attempts: number) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    await setImmediate();
    t.mock.timers.tick(250);
  }
}

test('OFF setup and capture accept missing notification permission and baselines', async t => {
  const { pages, failures, grant } = setup(t, 'OFF', snapshot);
  const check = pages.then(async page => {
    try { assert.equal((await page.evidence(0)).length, 1); }
    finally { await page.close(); }
    assert.deepEqual(failures, []);
    assert.deepEqual(grant.mock.calls.map(call => call.arguments), [
      [['notifications', 'local-network-access'], { origin }],
    ]);
  });
  void check.catch(() => {});
  await advanceSetup(t, 120);
  await check;
});

test('ON waits for the grant and zero baselines on every fixture Channel', async t => {
  let attempts = 0;
  const { pages } = setup(t, 'ON', () => {
    attempts++;
    if (attempts === 1) return snapshot({ baselines });
    if (attempts === 2) return snapshot({ granted: true, baselines: baselines.slice(0, 1) });
    return snapshot({ granted: true, baselines });
  });
  await advanceSetup(t, 2);
  const page = await pages;
  assert.equal(attempts, 3);
  await page.close();
});

test('page setup timeout records the last value of every flag in the error and raw row', async t => {
  let attempts = 0;
  const { pages, failures } = setup(t, 'ON', () => ++attempts === 1 ? snapshot({ baselines }) :
    snapshot({ granted: true, hidden: false, baselines: [['open', { floor: 1, read: 0 }]] }), false);
  const flags = { ready: true, subscribed: false, granted: true, hidden: false, baselines: false };
  const check = assert.rejects(pages, { message: `Page 0 did not confirm the ON Member fixture (${JSON.stringify(flags)})` });
  void check.catch(() => {});
  await advanceSetup(t, 120);
  await check;
  assert.equal(attempts, 120);
  assert.deepEqual(failures, [{ pageIndex: 0, flags }]);
});
