import type { Hop } from '../../web/scripts/first-paint-startup-diag-proxy.ts';
import type { BrowserMode, Profile } from './browser-matrix.ts';
import type { FrozenRead, ReadName } from './browser-reads.ts';
import type { Arm, Route } from './plan.ts';

export type Timing = {
  name: ReadName;
  start: number; headers: number | null; end: number | null;
  parse?: number | null; browserQueue?: number | null; bytes: number | null; encoding: string | null;
  status: number | null; shape: boolean | null; protocol: string | null;
  hop?: Hop;
};
export type Attempt = {
  reads: Timing[];
  failures: string[];
  hops: Hop[];
  detail?: unknown;
};

export type BrowserInput = { caddy: URL; direct: URL; cookie: string };
type Proxy = Awaited<ReturnType<typeof import('../../web/scripts/first-paint-startup-fault.ts').startStartupProxy>>;
type Trace = ReturnType<typeof import('../../web/scripts/first-paint-startup-diag-proxy.ts').diagnosticProxy>;

export type BrowserWorker = {
  version: string;
  proxy: Proxy;
  trace: Trace;
  warmups(signal: AbortSignal): AsyncGenerator<Attempt>;
  capture(options: { route: Route; profile: Profile; mode: BrowserMode | 'setup'; run: number;
    frozen?: FrozenRead[]; signal: AbortSignal }): Promise<Attempt & { frozen?: FrozenRead[] }>;
  close(): Promise<void>;
};
export type LaunchWorker = (input: BrowserInput, arm: Arm, output: string, signal: AbortSignal) => Promise<BrowserWorker>;
