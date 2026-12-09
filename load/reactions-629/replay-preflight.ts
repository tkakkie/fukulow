import { verifyReplayArm } from './arm-provenance.ts';
import type { Stack } from '../slice5/stack.ts';
import type { CommandBudget } from './bounded-exec.ts';
import { config, type Arm, type Cell, type Surface } from './config.ts';
import { verifyMixedPages, type MixedChannel, type MixedPage, type MixedPosition } from './mixed-overlay.ts';
import { assertStatementLoggingOff } from './protocol-logging.ts';
import { replayDatabase } from './replay-database.ts';
import { bindBackground, bindStatements, sessionRecheckCalls } from './statement-bindings.ts';
import { judgeStatementIntervals } from './statement-bracket.ts';
import { readStatementObservation, readStatementSnapshot, type SnapshotRead } from './statement-observer.ts';

type Fixture = Readonly<Record<string, string>> & { readonly base: string };
type Input = {
  arm: Arm;
  candidate: string;
  build: Parameters<typeof verifyReplayArm>[2];
  stack: Pick<Stack, 'app' | 'db' | 'network'>;
  fixture: Fixture;
  observerRole: string;
  refillRole: string;
  purgerRole: string;
  calibration?: boolean;
} & ({ cell: 'b'; channels: readonly MixedChannel[]; readPage: (page: MixedPage) => Promise<readonly MixedPosition[]> }
  | { cell: Exclude<Cell, 'b'> });

type Evidence = {
  cell: Cell;
  candidate: string;
  provenance: ReturnType<typeof verifyReplayArm>;
  databaseContainer: string;
  fixture: Fixture;
  overlayLabel: string | null;
  mixed: Awaited<ReturnType<typeof verifyMixedPages>> | null;
  statements: ReturnType<typeof bindStatements>;
};

// Call outside the bracket, after untimed probes have populated pg_stat_statements.
export async function prepareReplayBlock(input: Input, record: (evidence: Evidence) => void | Promise<void>) {
  const { arm, candidate, build, stack, cell } = input;
  const fixture = { ...input.fixture };
  const required = cell === 'a' ? [fixture.base] : [fixture.base, fixture.expansion, fixture.overlay];
  if (![...required, ...Object.values(fixture)].every(hash => /^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('Missing or invalid replay fixture checksums');
  }
  const app = stack.app;
  const database = replayDatabase(stack, input.observerRole, input.refillRole, input.purgerRole);
  const verifyArm = () => verifyReplayArm(arm, candidate, build, app);
  const initial = verifyArm();
  if (initial.container !== database.app) throw new Error('Replay arm changed before preflight');
  const mixed = cell === 'b' ? await verifyMixedPages(arm, input.channels, input.readPage) : null;
  const observation = readStatementObservation(database.sql, database.roles);
  const statements = bindStatements(arm, observation);
  const provenance = verifyArm();
  if (provenance.container !== initial.container || provenance.startedAt !== initial.startedAt) {
    throw new Error('Replay arm changed during preflight');
  }
  const checkArm = () => {
    const current = verifyArm();
    if (current.container !== provenance.container || current.startedAt !== provenance.startedAt) {
      throw new Error('Replay arm changed since preflight');
    }
  };
  const overlayLabel = cell === 'f' ? config.replay.cells.f.checksumLabel : null;
  await record(structuredClone({ cell, candidate, provenance, databaseContainer: database.db, fixture, overlayLabel, mixed, statements }));
  const snapshot = (maintenanceResets: Readonly<Record<string, string | null>>) =>
    readStatementSnapshot(database.sql, maintenanceResets);
  const sameDatabase = (read: Pick<SnapshotRead, 'instance' | 'dbid'>) =>
    read.instance === statements.instance && read.dbid === statements.dbid;
  const missingAtStart = (surface: Surface, read: SnapshotRead) =>
    Object.values(statements.surfaces[surface].bindings).some(key => !read.snapshot.entries.some(entry =>
      entry.dbid === key.dbid && entry.userid === key.userid && entry.toplevel === key.toplevel && entry.queryid === key.queryid));
  const judgeIntervals = (surface: Surface, pages: number,
    intervals: readonly { before: SnapshotRead; after: SnapshotRead }[]) => {
    try {
      checkArm();
    } catch {
      return { status: 'INVALID' as const, reason: 'replay arm failed verification after timing' };
    }
    if (intervals.some(({ before, after }) => !sameDatabase(before) || !sameDatabase(after))) {
      return { status: 'INVALID' as const, reason: 'observer instance or database changed' };
    }
    if (intervals.some(({ before }) => missingAtStart(surface, before))) {
      return { status: 'INVALID' as const, reason: 'preregistered statement missing at block start' };
    }
    try {
      const background = bindBackground(arm, statements, intervals.at(-1)?.after.snapshot.entries ?? []);
      return judgeStatementIntervals(surface, arm, pages, statements.surfaces[surface].bindings,
        intervals.map(({ before, after }) => ({ before: before.snapshot, after: after.snapshot })), background);
    } catch (error) {
      return { status: 'INVALID' as const, reason: error instanceof Error ? error.message : 'Background statement binding failed' };
    }
  };
  return {
    assertLoggingOff: () => assertStatementLoggingOff(database.sql),
    sessionRecheckCalls: async (budget: CommandBudget) => {
      const current = await readStatementObservation(query => database.sqlWithin(query, budget), database.roles);
      if (!sameDatabase(current) || current.roles.api !== statements.roles.api)
        throw new Error('Session recheck observer changed database or role');
      return sessionRecheckCalls(current);
    },
    before(surface: Surface, maintenanceResets: Readonly<Record<string, string | null>>, scan?: () => void) {
      if (input.calibration) throw new Error('Calibration cannot open a timed bracket');
      checkArm();
      assertStatementLoggingOff(database.sql);
      scan?.();
      const read = snapshot(maintenanceResets);
      if (!sameDatabase(read)) throw new Error('Observer instance or database changed before timing');
      if (missingAtStart(surface, read)) throw new Error('Preregistered statement missing before timing');
      return read;
    },
    after(maintenanceResets: Readonly<Record<string, string | null>>, scan?: () => void) {
      const read = snapshot(maintenanceResets);
      scan?.();
      assertStatementLoggingOff(database.sql);
      return read;
    },
    judge: (surface: Surface, pages: number, before: SnapshotRead, after: SnapshotRead) =>
      judgeIntervals(surface, pages, [{ before, after }]),
    judgeIntervals,
  };
}
