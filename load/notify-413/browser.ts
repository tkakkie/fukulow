import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startupChromium } from '../../web/scripts/first-paint-startup-chromium.ts';
import { bounded } from '../startup-1367-diag/browser-deadline.ts';
import { browserSpy, type Spy } from './browser-spy.ts';
import type { Fixture } from './fixture.ts';
import type { Block } from './plan.ts';
import { root } from './process.ts';

type Playwright = typeof import('../../web/node_modules/@playwright/test/index.js');
const webRequire = createRequire(join(root, 'web/package.json'));

export async function browserHost(output: string, owner: string, invalid: (error: unknown) => Promise<void>) {
  const { chromium } = webRequire('@playwright/test') as Playwright;
  const launcher = startupChromium(output, { owner, directory: output }, invalid);
  const browser = await chromium.launch({ ...launcher.options, args: [launcher.marker] });
  try { await launcher.verifyAffinity?.('after-launch'); }
  catch (error) { await browser.close(); throw error; }
  return { browser, affinity: launcher.verifyAffinity, close: () => launcher.close(browser) };
}
type Browser = Awaited<ReturnType<typeof browserHost>>['browser'];

const mime: Record<string, string> = { js: 'application/javascript', css: 'text/css', wasm: 'application/wasm',
  svg: 'image/svg+xml', woff2: 'font/woff2', png: 'image/png' };

export async function setupPages(browser: Browser, kit: string, origin: string, fixture: Fixture, block: Block, signal: AbortSignal) {
  let crashes = 0;
  let closing = false;
  const onDisconnect = () => { if (!closing) crashes++; };
  browser.on('disconnected', onDisconnect);
  const contexts: Awaited<ReturnType<Browser['newContext']>>[] = [];
  const pages: Awaited<ReturnType<(typeof contexts)[number]['newPage']>>[] = [];
  const problems: string[] = [];
  const index = readFileSync(join(kit, 'observer/index.html'));
  const assets = new Map<string, Buffer>();

  async function close() {
    closing = true;
    browser.off('disconnected', onDisconnect);
    await bounded(Promise.all(contexts.map(context => context.close())), AbortSignal.timeout(30_000));
  }

  async function create(member: Fixture['pages'][number], pageIndex: number) {
    signal.throwIfAborted();
    const context = await browser.newContext({ ignoreHTTPSErrors: true, permissions: ['notifications'],
      viewport: { width: 1280, height: 900 } });
    contexts.push(context);
    const signedIn = await context.request.post(origin + '/api/v1/session', {
      data: { email: member.email, password: member.password }, timeout: 15_000,
    });
    if (!signedIn.ok()) throw new Error(`Member sign-in returned ${signedIn.status()}`);
    const me = await context.request.get(`${origin}/api/v1/orgs/${fixture.org}/me`, { timeout: 15_000 });
    const identity = me.ok() ? await me.json() : undefined;
    if (identity?.member?.id !== member.member || identity.member.role !== 'member') throw new Error('Distinct Member sign-in did not verify');

    await context.addInitScript(browserSpy, pageIndex);
    await context.route(url => url.origin === origin && (url.pathname.startsWith('/o/') || url.pathname.startsWith('/assets/')), async route => {
      const url = new URL(route.request().url());
      if (route.request().isNavigationRequest()) return route.fulfill({ contentType: 'text/html', body: index });
      const name = basename(url.pathname);
      const type = mime[name.split('.').at(-1) ?? ''];
      if (url.pathname !== `/assets/${name}` || !type) return route.abort();
      let content = assets.get(name);
      if (!content) {
        content = readFileSync(join(kit, 'observer/assets', name));
        assets.set(name, content);
      }
      await route.fulfill({ body: content, contentType: type });
    });
    const page = await context.newPage();
    pages[pageIndex] = page;
    page.on('crash', () => { crashes++; });
    page.on('close', () => { if (!closing) crashes++; });
    page.on('pageerror', () => { problems.push(`Page ${pageIndex} uncaught script error`); });
    let subscribed = false;
    let ready = false;
    page.on('websocket', socket => {
      if (!new URL(socket.url()).pathname.endsWith('/ws')) return;
      socket.on('framereceived', ({ payload }) => {
        try {
          const frame = JSON.parse(String(payload));
          if (frame.type === 'subscribed' && frame.channel_id === fixture.open) subscribed = true;
          if (frame.type === 'activity_ready') ready = true;
        } catch { problems.push(`Page ${pageIndex} unreadable WebSocket frame`); }
      });
    });
    await page.goto(`${origin}/o/${fixture.org}/c/${fixture.open}`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    const settings = page.getByRole('button', { name: '設定', exact: true });
    await settings.click({ timeout: 30_000 });
    const dialog = page.getByRole('dialog', { name: '設定' });
    const toggle = dialog.getByRole('checkbox', { name: 'デスクトップ通知' });
    if (await toggle.isChecked({ timeout: 15_000 })) throw new Error('Desktop notifications did not start OFF');
    if (block.arm === 'ON') {
      await toggle.click({ timeout: 15_000 });
      await toggle.and(page.locator(':checked')).waitFor({ state: 'attached', timeout: 15_000 });
    }
    if (await toggle.isChecked() !== (block.arm === 'ON')) throw new Error('Desktop notification arm was not applied');
    await dialog.getByRole('button', { name: '閉じる', exact: true }).click({ timeout: 15_000 });
    for (let i = 0; i < 120; i++) {
      signal.throwIfAborted();
      const state = await page.evaluate(() => (globalThis as unknown as { __notify413: Spy }).__notify413.snapshot());
      if (ready && subscribed && state.granted && state.hidden && (block.arm === 'OFF' ||
          member.channels.every(channel => state.baselines.some(([id, phase]) => id === channel && phase.floor === 0 && phase.read === 0)))) return;
      await delay(250, undefined, { signal });
    }
    throw new Error(`Page ${pageIndex} did not confirm the hidden Member fixture and notification baselines`);
  }

  try {
    // Stagger sign-ins to stay within the default per-IP in-flight budget.
    for (let first = 0; first < fixture.pages.length; first += 2) {
      const attempts = await Promise.allSettled(fixture.pages.slice(first, first + 2).map((page, i) => create(page, first + i)));
      const failure = attempts.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
  } catch (error) { await close(); throw error; }

  return { close, crashes: () => crashes, problems,
    async evidence(start: number) {
      return Promise.all(pages.map(async (page, i) => {
        const captured = await bounded(page.evaluate(() =>
          (globalThis as unknown as { __notify413: Spy }).__notify413.snapshot()), AbortSignal.timeout(15_000));
        if (!captured || !captured.hidden || !captured.granted) throw new Error(`Page ${i} observation unavailable`);
        problems.push(...captured.errors);
        const reads = captured.reads.filter(read => read.at >= start);
        const ids = new Set(reads.map(read => read.id));
        if (reads.some(read => read.end === null || read.status === null ||
            (read.channel && read.status === 200 && (read.events === undefined || read.last === undefined || read.hasMore === undefined)))) {
          problems.push(`Page ${i} has incomplete read evidence`);
        }
        return { id: fixture.pages[i].member, channels: fixture.pages[i].channels, reads, widths: captured.widths,
          notices: captured.notices.filter(notice => notice.at >= start),
          batches: captured.batches.filter(batch => ids.has(batch.id)) };
      }));
    },
  };
}
