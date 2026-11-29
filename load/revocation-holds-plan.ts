// #668 fixture, timeline and run order, as pre-registered (v3 plus the 2026-11-22 approval).
// Change these values only with the maintainer, never after seeing results.
import { m1Options, M1_OBSERVE_MS } from './revocation-holds-m1-plan.ts';

export const SOCKETS_PER_ACCOUNT = 32; // SocketLimits::per_account
export const BYSTANDERS = 1024;
export const GLOBAL_CAP = 4096; // holds GLOBAL_CAP
export const LIVE_QUEUE_CAPACITY = 256; // messages::LIVE_QUEUE_CAPACITY
export const SEND_BURST = 10; // per-Member send limit burst
export const MAX_BODY_CHARS = 4000;
export const REPEATS = 3;

export const CELLS = {
  H512: { accounts: 1, channels: 16 },
  H2048: { accounts: 1, channels: 64 },
  H4096: { accounts: 2, channels: 64 },
  Hcap: { accounts: 3, channels: 64 },
  // Account index 1 (the second Account) is restored to Member during the fault.
  Hfence: { accounts: 2, channels: 64, restoreAccount: 1 },
} as const satisfies Record<string, { accounts: number; channels: number; restoreAccount?: number }>;
export type Cell = keyof typeof CELLS;
export const CELL_NAMES = Object.keys(CELLS) as Cell[];
export const DURATIONS = { short: 3_500, long: 15_000 } as const; // recovery after the pass P, ms
export type Duration = keyof typeof DURATIONS;

/** Offsets from the expected fallback pass P, in ms. */
export const TIMELINE = {
  stall: -4_000, revoke: -3_000, fault: -300, resume: 100, restore: 2_000,
  holdsEndAfterRecovery: 10_000, baselineMs: 10_000,
  // The Hfence restore must complete by P + 2.5 s: before the fourth retry wave (+3.75 s) and
  // the short recovery (+3.5 s), so it fences parked holds inside the fault.
  restoreDeadline: 2_500,
  // A server close is logged, then the Close frame send may take up to 1 s (realtime.rs close());
  // 0.5 s more covers scheduling and log delivery.
  closeMargin: 1_500,
} as const;

export type GateTimes = { gateOn: [number, number]; gateOff: [number, number] };
/**
 * Each gate change is bounded by the time its statement was sent and the time it was
 * acknowledged. Every edge is chosen so that the uncertainty can never turn a FAIL into a PASS
 * or an INVALID run into a valid one.
 */
export function edges({ gateOn: [onBefore, onAfter], gateOff: [offBefore, offAfter] }: GateTimes) {
  return {
    // Health that must hold during the fault: the widest window the gate may have covered.
    healthFrom: onBefore, healthTo: offAfter,
    // Recovery rules are checked from both ends of the release interval.
    recoveryEarliest: offBefore, recoveryLatest: offAfter,
    // A revoked send is legal only before the gate-on statement was sent (floor 2b, notices).
    sendFrom: onBefore,
    // Counted floors (retries) and window membership: where the gate was certainly on.
    certainFrom: onAfter, certainTo: offBefore,
  };
}

export const baselineWindow = (run: { times: { stall: number } }): [number, number] => [run.times.stall - TIMELINE.baselineMs, run.times.stall];
export const restoreAccount = (cell: Cell): number | undefined => (CELLS[cell] as { restoreAccount?: number }).restoreAccount;
export const targetSockets = (cell: Cell) => CELLS[cell].accounts * SOCKETS_PER_ACCOUNT;
/** T: every target socket loses every revoked Channel. */
export const potentialHolds = (cell: Cell) => targetSockets(cell) * CELLS[cell].channels;
export const socketAccount = (socket: number) => Math.floor(socket / SOCKETS_PER_ACCOUNT);

export type Stall = { senders: number; messages: number; chars: number };
export const STALL_MESSAGES = 120;
export const STALL_DEFAULT: Stall = { senders: 12, messages: 10, chars: MAX_BODY_CHARS };
export function checkStall(stall: Stall) {
  if (![stall.senders, stall.messages, stall.chars].every(n => Number.isInteger(n) && n > 0)) throw new Error('stall options must be positive integers');
  if (stall.messages > SEND_BURST) throw new Error(`at most ${SEND_BURST} stall Messages per sender (send limit burst)`);
  if (stall.chars > MAX_BODY_CHARS) throw new Error(`at most ${MAX_BODY_CHARS} characters per stall Message`);
  // Half the live queue keeps well clear of the 256-entry overflow close.
  if (stall.senders * stall.messages > LIVE_QUEUE_CAPACITY / 2) throw new Error(`at most ${LIVE_QUEUE_CAPACITY / 2} stall Messages in total`);
  return stall;
}
// Four UTF-8 bytes per scalar maximise the bytes per Message.
export const stallBody = (chars: number) => '\u{1F989}'.repeat(chars);

export type PlannedRun = { kind: 'fault'; cell: Cell; duration: Duration; repeat: number } | { kind: 'control'; cell: Cell; repeat: number };
export const runId = (run: PlannedRun) => run.kind === 'fault' ? `${run.cell}-${run.duration}-r${run.repeat}` : `${run.cell}-control-r${run.repeat}`;
const shape = (run: PlannedRun) => run.kind === 'fault' ? `${run.cell}/${run.duration}` : `${run.cell}/control`;

/** Interleaved order: each repeat visits every cell, alternating direction so host drift affects all alike. */
export function planRuns(cells: readonly Cell[], durations: readonly Duration[], repeats: number, controls: boolean): PlannedRun[] {
  const runs: PlannedRun[] = [];
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const cell of repeat % 2 ? cells : [...cells].reverse()) {
      const order = repeat % 2 ? durations : [...durations].reverse();
      const faults = order.map(duration => ({ kind: 'fault', cell, duration, repeat }) as const);
      const control = controls ? [{ kind: 'control', cell, repeat } as const] : [];
      runs.push(...(repeat % 2 ? [...faults, ...control] : [...control, ...faults]));
    }
  }
  return runs;
}

/** Retry a setup abort in place, then stop the session if that retry also aborts. */
export function setupQueue<T>(runs: T[], identify: (run: T) => string) {
  let setupAborts = 0;
  function* attempts() {
    for (const run of runs) {
      setupAborts = 0;
      const id = identify(run);
      yield { run, id };
      if (setupAborts === 1) yield { run, id: `${id}-setup-retry` };
      if (setupAborts === 2) return;
    }
  }
  return { attempts, abort: () => ++setupAborts < 2 };
}

/** Append up to three replacements per shape. Setup aborts do not count as runs. */
export function replacementQueue(initial: PlannedRun[]) {
  const runs = [...initial];
  const queue = setupQueue(runs, runId);
  const record = (run: PlannedRun, outcome: 'setup abort' | 'INVALID' | 'PASS' | 'FAIL' | 'CONTROL') => {
    if (outcome === 'setup abort') return queue.abort();
    if (outcome === 'INVALID') {
      const key = shape(run);
      const scheduled = runs.filter(r => shape(r) === key).length;
      if (scheduled < 2 * REPEATS) runs.push({ ...run, repeat: scheduled + 1 });
    }
    return true;
  };
  return { attempts: queue.attempts, record };
}

// A rehearsal reports counts only. A formal run is the registered 3 repeats with controls.
export type Options = { out: string; cells: Cell[]; durations: Duration[]; repeats: number; controls: boolean; rehearsal: boolean; e6ObserveMs: number; stall: Stall; overheadSummary?: string; m1?: { rehearsalBlock: boolean } };
export function parseOptions(args: readonly string[]): Options {
  const option = (name: string) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const out = option('--out');
  if (!out) throw new Error('Use --out /absolute/new/external/directory');
  const list = <T extends string>(name: string, allowed: readonly T[]) => {
    const values = option(name)?.split(',') ?? [...allowed];
    if (!values.length || values.some(v => !allowed.includes(v as T))) throw new Error(`${name} accepts ${allowed.join(',')}`);
    return values as T[];
  };
  const repeats = Number(option('--repeats') ?? REPEATS);
  if (!Number.isInteger(repeats) || repeats < 1) throw new Error('--repeats must be a positive integer');
  const controls = option('--controls') ?? 'on';
  if (controls !== 'on' && controls !== 'off') throw new Error('--controls accepts on,off');
  const rehearsal = args.includes('--rehearsal');
  if (!rehearsal && args.some(arg => arg.startsWith('--stall-'))) throw new Error('--stall-* options require --rehearsal');
  const observe = option('--e6-observe-ms');
  const e6ObserveMs = Number(observe ?? 0);
  if (args.includes('--e6-observe-ms') && (!observe?.trim() || !Number.isSafeInteger(e6ObserveMs) || e6ObserveMs < 0)) {
    throw new Error('--e6-observe-ms requires a non-negative integer');
  }
  if (e6ObserveMs > 0 && !rehearsal) throw new Error('--e6-observe-ms > 0 requires --rehearsal');
  const m1 = m1Options(args, rehearsal, e6ObserveMs, repeats);
  const overheadSummary = option('--overhead-summary');
  if (args.includes('--overhead-summary') && (rehearsal || !overheadSummary || overheadSummary.startsWith('--'))) {
    throw new Error('--overhead-summary requires a saved overhead summary file and a formal run');
  }
  const number = (name: string, fallback: number) => Number(option(name) ?? fallback);
  const stall = checkStall({
    senders: number('--stall-senders', STALL_DEFAULT.senders),
    messages: number('--stall-messages', STALL_DEFAULT.messages),
    chars: number('--stall-chars', STALL_DEFAULT.chars),
  });
  if (!rehearsal && (repeats !== REPEATS || controls !== 'on')) throw new Error(`a formal run needs --repeats ${REPEATS} and --controls on; use --rehearsal for anything else`);
  return { out, cells: list('--cells', CELL_NAMES), durations: list('--durations', ['short', 'long'] as const), repeats, controls: controls === 'on', rehearsal, e6ObserveMs: m1 ? M1_OBSERVE_MS : e6ObserveMs, stall,
    ...(m1 ? { m1 } : {}), ...(overheadSummary ? { overheadSummary } : {}) };
}
