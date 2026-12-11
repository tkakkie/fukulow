import { readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import timers from 'node:timers/promises';
import { bounded } from '../startup-1367-diag/browser-deadline.ts';
import type { Browser } from './browser-driver.ts';
import { browserSpy, type Spy } from './browser-spy.ts';
import type { BurstSocket, PageSetupFailure } from './evidence.ts';
import type { Fixture } from './fixture.ts';
import type { Block } from './plan.ts';

const mime: Record<string, string> = { js: 'application/javascript', css: 'text/css', wasm: 'application/wasm',
  svg: 'image/svg+xml', woff2: 'font/woff2', png: 'image/png' };

export async function setupPages(browser: Browser, kit: string, origin: string, fixture: Fixture, block: Block, signal: AbortSignal,
  recordSetupFailure: (failure: PageSetupFailure) => void) {
  let crashes = 0;
  let closing = false;
  const onDisconnect = () => { if (!closing) crashes++; };
  browser.on('disconnected', onDisconnect);
  const contexts: Awaited<ReturnType<Browser['newContext']>>[] = [];
  const pages: Awaited<ReturnType<(typeof contexts)[number]['newPage']>>[] = [];
  const burstSockets: BurstSocket[] = [];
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
    const context = await browser.newContext({ ignoreHTTPSErrors: true,
      viewport: { width: 1280, height: 900 } });
    contexts.push(context);
    // Chromium's local network checks can block WSS from the route-fulfilled observer page.
    await context.grantPermissions(['notifications', 'local-network-access'], { origin });
    // Playwright request errors can include cookies and Session tags in their call logs.
    const signedIn = await context.request.post(origin + '/api/v1/session', {
      data: { email: member.email, password: member.password }, timeout: 15_000,
    }).catch(() => { throw new Error('Member sign-in request failed'); });
    if (!signedIn.ok()) throw new Error(`Member sign-in returned ${signedIn.status()}`);
    const me = await context.request.get(`${origin}/api/v1/orgs/${fixture.org}/me`, { timeout: 15_000 })
      .catch(() => { throw new Error('Member identity request failed'); });
    const identity = me.ok() ? await me.json() as { member?: { id: string; role: string } } : undefined;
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
    const burstSocket: BurstSocket = { activity: [], subscribed: false, creates: 0 };
    burstSockets[pageIndex] = burstSocket;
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
          if (!fixture.burstChannel) return;
          if (frame.type === 'channel_activity' && frame.channel_id === fixture.burstChannel) burstSocket.activity.push(frame.seq);
          if (frame.type === 'subscribed' && frame.channel_id === fixture.burstChannel) burstSocket.subscribed = true;
          if (frame.type === 'message' && frame.kind === 'create' && frame.message?.channel_id === fixture.burstChannel) burstSocket.creates++;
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
    for (let attempt = 1; ; attempt++) {
      signal.throwIfAborted();
      const state = await page.evaluate(() => (globalThis as unknown as { __notify413: Spy }).__notify413.snapshot());
      const baselines = member.channels.every(channel =>
        state.baselines.some(([id, phase]) => id === channel && phase.floor === 0 && phase.read === 0));
      const flags = { ready, subscribed, granted: state.granted, hidden: state.hidden, baselines };
      if (flags.ready && flags.subscribed && flags.hidden && (block.arm === 'OFF' || (flags.granted && flags.baselines))) return;
      if (attempt === 120) {
        recordSetupFailure({ pageIndex, flags });
        throw new Error(`Page ${pageIndex} did not confirm the ${block.arm} Member fixture (${JSON.stringify(flags)})`);
      }
      await timers.setTimeout(250, undefined, { signal });
    }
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
        if (!captured || !captured.hidden || (block.arm === 'ON' && !captured.granted)) throw new Error(`Page ${i} observation unavailable`);
        problems.push(...captured.errors);
        const reads = captured.reads.filter(read => read.at >= start);
        const ids = new Set(reads.map(read => read.id));
        if (reads.some(read => read.end === null || read.status === null ||
            (read.channel && read.status === 200 && (read.events === undefined || read.last === undefined || read.hasMore === undefined)))) {
          problems.push(`Page ${i} has incomplete read evidence`);
        }
        return { id: fixture.pages[i].member, channels: fixture.pages[i].channels, reads, widths: captured.widths,
          notices: captured.notices.filter(notice => notice.at >= start),
          batches: captured.batches.filter(batch => ids.has(batch.id)),
          ...(fixture.burstChannel && { burstSocket: burstSockets[i] }) };
      }));
    },
  };
}
