import { createRequire } from 'node:module';
import { join } from 'node:path';
import { root } from './process.ts';

type Locator = {
  click(options: { timeout: number }): Promise<void>;
  isChecked(options?: { timeout: number }): Promise<boolean>;
  and(other: Locator): Locator;
  waitFor(options: { state: 'attached'; timeout: number }): Promise<void>;
  getByRole(role: string, options: { name: string; exact?: boolean }): Locator;
};
type Response = { ok(): boolean; status(): number; json(): Promise<unknown> };
type RouteRequest = { url(): string; isNavigationRequest(): boolean };
type Route = {
  request(): RouteRequest;
  fulfill(options: { contentType: string; body: string | Buffer }): Promise<void>;
  abort(): Promise<void>;
};
type Socket = {
  url(): string;
  on(event: 'framereceived', listener: (frame: { payload: string | Buffer }) => void): void;
};
type Page = Pick<Locator, 'getByRole'> & {
  goto(url: string, options: { waitUntil: 'domcontentloaded'; timeout: number }): Promise<unknown>;
  evaluate<T>(read: () => T): Promise<T>;
  locator(selector: string): Locator;
  on(event: 'crash' | 'close' | 'pageerror', listener: () => void): void;
  on(event: 'websocket', listener: (socket: Socket) => void): void;
};
type Context = {
  request: {
    post(url: string, options: { data: object; timeout: number }): Promise<Response>;
    get(url: string, options: { timeout: number }): Promise<Response>;
  };
  grantPermissions(permissions: string[], options: { origin: string }): Promise<void>;
  addInitScript<T>(script: (arg: T) => unknown, arg: T): Promise<void>;
  route(match: (url: URL) => boolean, handler: (route: Route) => Promise<void>): Promise<void>;
  newPage(): Promise<Page>;
  close(): Promise<void>;
};
export type Browser = {
  newContext(options: { ignoreHTTPSErrors: boolean; viewport: { width: number; height: number } }): Promise<Context>;
  on(event: 'disconnected', listener: () => void): void;
  off(event: 'disconnected', listener: () => void): void;
  version(): string;
  close(): Promise<void>;
};
type LaunchOptions = {
  executablePath: string;
  handleSIGINT: boolean;
  handleSIGTERM: boolean;
  handleSIGHUP: boolean;
  env: NodeJS.ProcessEnv;
};
type StartupChromium = (output: string, ownership: { owner: string; directory: string }, invalidate: (error: unknown) => Promise<void>,
  host: { executable: () => string }) => {
  marker: string;
  options: LaunchOptions;
  verifyAffinity?: (boundary?: 'after-launch' | 'page-setup' | 'after-capture', run?: number) => Promise<void>;
  close(browser: Pick<Browser, 'close'>): Promise<void>;
};

export function monitorBrowser(browser: Browser, launcher: Pick<ReturnType<StartupChromium>, 'verifyAffinity' | 'close'>) {
  let affinityFailure: { error: unknown } | undefined;
  return {
    browser,
    async affinity(...args: Parameters<NonNullable<ReturnType<StartupChromium>['verifyAffinity']>>) {
      try { await launcher.verifyAffinity?.(...args); }
      catch (error) { affinityFailure = { error }; throw error; }
    },
    async close() {
      try { await launcher.close(browser); }
      catch (error) {
        // The launcher rethrows a latched affinity error after successful browser cleanup.
        if (!affinityFailure || error !== affinityFailure.error) throw error;
      }
    },
  };
}

export async function browserHost(output: string, owner: string, invalid: (error: unknown) => Promise<void>) {
  // Like the #1367 diagnostic, load the web-owned Chromium code only on the run host.
  const workerModule = '../../web/scripts/first-paint-startup-chromium.ts';
  const { startupChromium } = await import(workerModule) as { startupChromium: StartupChromium };
  const webRequire = createRequire(join(root, 'web/package.json'));
  const { chromium } = webRequire('@playwright/test') as {
    chromium: {
      executablePath(): string;
      launch(options: LaunchOptions & { channel: 'chromium'; args: string[] }): Promise<Browser>;
    };
  };
  // Headless Shell reports Notification.permission as denied despite a Playwright grant.
  const launcher = startupChromium(output, { owner, directory: output }, invalid, { executable: () => chromium.executablePath() });
  const browser = await chromium.launch({ ...launcher.options, channel: 'chromium', args: [launcher.marker] });
  return monitorBrowser(browser, launcher);
}
