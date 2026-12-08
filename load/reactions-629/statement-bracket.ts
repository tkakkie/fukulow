import { isDeepStrictEqual } from 'node:util';
import { config, type Arm, type Surface } from './config.ts';

export type StatementKey = {
  readonly dbid: number;
  readonly userid: number;
  readonly toplevel: boolean;
  readonly queryid: string; // PostgreSQL bigint, preserved without JS rounding.
};

export type Counters = {
  readonly calls: number;
  readonly sharedHit: number;
  readonly sharedRead: number;
  readonly sharedDirtied: number;
  readonly sharedWritten: number;
  readonly localHit: number;
  readonly localRead: number;
  readonly localDirtied: number;
  readonly localWritten: number;
  readonly tempRead: number;
  readonly tempWritten: number;
};

type Entry = StatementKey & Counters & { readonly statsSince: string; readonly query?: string | null };
export type ObserverSnapshot = {
  readonly statementsReset: string | null;
  readonly dealloc: number;
  readonly databaseReset: string | null;
  readonly maintenanceResets: Readonly<Record<string, string | null>>;
  readonly entries: readonly Entry[];
};
export type Bindings = Readonly<Record<string, StatementKey>>;

const counters = ['calls', 'sharedHit', 'sharedRead', 'sharedDirtied', 'sharedWritten', 'localHit', 'localRead',
  'localDirtied', 'localWritten', 'tempRead', 'tempWritten'] as const satisfies readonly (keyof Counters)[];
const shared = ['sharedHit', 'sharedRead', 'sharedDirtied', 'sharedWritten'] as const;
const key = ({ dbid, userid, toplevel, queryid }: StatementKey) => JSON.stringify([dbid, userid, toplevel, queryid]);
const validCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const index = (entries: readonly Entry[]) => new Map(entries.map(entry => [key(entry), entry]));

const invalid = (reason: string) => ({ status: 'INVALID' as const, reason });
type StatementInterval = { before: ObserverSnapshot; after: ObserverSnapshot };

function statementDeltas({ before, after }: StatementInterval) {
  if (!validCount(before.dealloc) || before.dealloc !== after.dealloc ||
      before.statementsReset !== after.statementsReset || before.databaseReset !== after.databaseReset ||
      !isDeepStrictEqual(before.maintenanceResets, after.maintenanceResets)) return 'global reset marker changed';
  const from = index(before.entries);
  const to = index(after.entries);
  if (from.size !== before.entries.length || to.size !== after.entries.length) return 'duplicate observer entry';
  for (const [id, entry] of from) {
    if (to.get(id)?.statsSince !== entry.statsSince) return `entry reset or disappeared: ${id}`;
  }

  const deltas = new Map<string, Counters>();
  for (const [id, entry] of to) {
    const earlier = from.get(id);
    const values = counters.map(counter => [counter, entry[counter] - (earlier?.[counter] ?? 0)] as const);
    if (!entry.statsSince || !values.every(([counter, delta]) => validCount(delta) &&
        validCount(entry[counter]) && (!earlier || validCount(earlier[counter])))) {
      return `invalid or decreasing counters: ${id}`;
    }
    deltas.set(id, Object.fromEntries(values) as Counters);
  }
  return deltas;
}

export function judgeStatementBracket(
  surface: Surface, arm: Arm, pages: number, bindings: Bindings, before: ObserverSnapshot, after: ObserverSnapshot,
  maintenance: Bindings = {},
) {
  return judgeStatementIntervals(surface, arm, pages, bindings, [{ before, after }], maintenance);
}

export function judgeStatementIntervals(
  surface: Surface, arm: Arm, pages: number, bindings: Bindings, intervals: readonly StatementInterval[],
  maintenance: Bindings = {},
) {
  if (!validCount(pages) || pages === 0 || !intervals.length) return invalid('missing or invalid page count');
  const { target, support } = config.replay.observer.statements[surface];
  const purger = config.replay.observer.purgerStatements[arm];
  const labels = [...target, ...support].map(statement => statement.sql).concat(purger);
  if (labels.some(label => !Object.hasOwn(bindings, label)) ||
      new Set(labels.map(label => key(bindings[label]))).size !== labels.length) {
    return invalid('missing or ambiguous preregistered statement key');
  }

  const deltas = new Map<string, Counters>();
  let previous: ObserverSnapshot | undefined;
  for (const interval of intervals) {
    if (previous) {
      // Preserve reset detection across the block while excluding all idle deltas.
      const gap = statementDeltas({ before: previous, after: interval.before });
      if (typeof gap === 'string') return invalid(gap);
    }
    const timed = statementDeltas(interval);
    if (typeof timed === 'string') return invalid(timed);
    for (const [id, delta] of timed) {
      const total = deltas.get(id);
      deltas.set(id, total ? Object.fromEntries(counters.map(counter =>
        [counter, total[counter] + delta[counter]])) as Counters : delta);
    }
    previous = interval.after;
  }

  let statementCalls = 0;
  for (const statement of [...target, ...support]) {
    const id = key(bindings[statement.sql]);
    const calls = deltas.get(id)?.calls;
    if (calls === undefined || calls !== pages * statement.callsPerPage) {
      return invalid(`unexpected call count: ${statement.sql}`);
    }
    statementCalls += calls;
  }
  const known = new Set(labels.map(label => key(bindings[label])));
  for (const value of Object.values(maintenance)) {
    const id = key(value);
    if (known.has(id)) return invalid('ambiguous background statement key');
    known.add(id);
  }
  for (const [id, delta] of deltas) {
    if (!known.has(id) && shared.some(counter => delta[counter] > 0)) return invalid(`unexpected shared-buffer activity: ${id}`);
  }
  const targetBuffers = [...target].reduce<number>((sum, statement) => {
    const delta = deltas.get(key(bindings[statement.sql]))!;
    return sum + delta.sharedHit + delta.sharedRead;
  }, 0);
  const background = Object.fromEntries([...purger.map(sql => [sql, bindings[sql]] as const),
    ...Object.entries(maintenance)].map(([sql, identity]) => [sql, deltas.get(key(identity)) ?? null]));
  return { status: 'PASS' as const, pages, statementCalls, statementsPerPage: statementCalls / pages,
    targetBuffers, buffersPerPage: targetBuffers / pages, background };
}

export function observedStatementsPerPage(blocks: readonly ReturnType<typeof judgeStatementBracket>[]): number | null {
  const first = blocks[0];
  if (first?.status !== 'PASS' || blocks.length !== config.replay.blockOrder.length ||
      !Array.from(blocks).every(block => block?.status === 'PASS' && block.statementsPerPage === first.statementsPerPage)) {
    return null;
  }
  return first.statementsPerPage;
}

export function poolStatementBuffers(blocks: readonly ReturnType<typeof judgeStatementBracket>[]): number | null {
  if (blocks.length !== config.replay.blockOrder.length || blocks.some(block => block.status !== 'PASS')) return null;
  let pages = 0;
  let buffers = 0;
  for (const block of blocks) {
    if (block.status === 'PASS') {
      pages += block.pages;
      buffers += block.targetBuffers;
    }
  }
  return buffers / pages;
}
