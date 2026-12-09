import assert from 'node:assert/strict';
import { execute, prepare } from './arguments.ts';
import { boundedCommand } from '../bench.ts';
import type { CensusQuery } from './census.ts';
import { planFacts, readExplain, type Explain } from './explain.ts';
import type { Fixture } from './fixture.ts';
import { productionPerCycle, samples } from './joint-criteria.ts';
import type { JointCell } from './joint-plan.ts';
import { type Cell } from './plan.ts';
import { transaction, withPsql, type Query, type Timeout } from './psql.ts';
import { delta, statSnapshot, type Stats } from './stats.ts';
import { rollbackV4, V4SqlError, v4Statement } from './v4.ts';
import { selectionSql, type Pages } from './variants.ts';

export type Sample = {outcome: 'completed' | 'search_timeout' | '> 60 s'; ms: number | null;
  wallMs: number; stats: Stats; explain?: Explain; facts?: ReturnType<typeof planFacts>; guardElapsedMs?: number};

export function statementResult(output: string, timeout: Timeout, guardFired: boolean) {
  const results = output.split('\n');
  const state = results.pop();
  const timing = results.at(-1)?.match(/^Time: (\d+(?:\.\d+)?) ms(?: .*)?$/);
  if (timing) results.pop();
  const ms = timing ? Number(timing[1]) : null;
  if (state === '00000' && !guardFired) {
    assert.ok(ms !== null, 'Missing in-container \\timing');
    return {outcome: 'completed' as const, ms, body: results.join('\n')};
  }
  if (state === '57014' && timeout === 'production') return {outcome: 'search_timeout' as const, ms, body: ''};
  if (guardFired && timeout === 'guard' && (state === '57014' || state === '00000')) {
    return {outcome: '> 60 s' as const, ms: null, body: ''};
  }
  throw new Error(`Unexpected psql statement SQLSTATE ${state}`);
}

async function take(query: Query, fixture: Fixture, statement: string, timeout: Timeout, pid: number,
  explain?: {timing: boolean; standalone?: boolean}, setup = '', v4 = false, recordGuard = false): Promise<Sample> {
  const before = await statSnapshot(query);
  // Block T uses a cancel guard while keeping statement_timeout disabled.
  const begin = transaction(fixture, timeout === 'guard' ? 'none' : timeout);
  if (v4) {
    await query(begin);
    if (setup) await v4Statement(query, setup);
  } else {
    await query(begin + '\n' + setup);
  }
  const started = performance.now();
  const sql = explain ? `EXPLAIN (ANALYZE, BUFFERS, TIMING ${explain.timing ? 'ON' : 'OFF'}, FORMAT JSON) ${statement}` : statement;
  let guardFired = false;
  let guardElapsedMs: number | undefined;
  let cancelError: unknown;
  const guard = timeout === 'guard' ? setTimeout(() => {
    guardFired = true;
    if (recordGuard) guardElapsedMs = performance.now() - started;
    try {
      boundedCommand('docker', ['exec', '-i', fixture.container, 'psql', '-XqAt', '-v', 'ON_ERROR_STOP=1',
        '-U', fixture.owner, '-d', fixture.database], 10_000, `SELECT pg_cancel_backend(${pid});`);
    }
    catch (error) { cancelError = error; }
  }, samples.T.guardMs) : undefined;
  let output: string;
  try {
    output = await query(`\\set ON_ERROR_STOP 0
\\timing on
${sql};
\\timing off
\\echo :SQLSTATE
\\set ON_ERROR_STOP 1`, timeout === 'guard' ? 75_000 : undefined);
  } finally {
    if (guard) clearTimeout(guard);
  }
  if (cancelError) throw cancelError;
  const wallMs = performance.now() - started;
  const state = output.split('\n').at(-1);
  if (v4 && state !== '00000' && !(state === '57014' && (timeout === 'production' || guardFired))) {
    await rollbackV4(query, state, true);
  }
  const {outcome, ms, body} = statementResult(output, timeout, guardFired);
  await query(outcome === 'completed' ? 'COMMIT;' : 'ROLLBACK;');
  const stats = delta(before, await statSnapshot(query));
  const plan = explain && outcome === 'completed' ? readExplain(body) : undefined;
  return {outcome, ms, wallMs, stats, explain: plan, facts: plan && planFacts(plan, !!explain?.standalone),
    ...(guardElapsedMs === undefined ? {} : {guardElapsedMs})};
}

async function ready(query: Query, io: boolean) {
  const facts = JSON.parse(await query(`SELECT json_build_object('pid', pg_backend_pid(),
    'role',current_user, 'io', current_setting('track_io_timing'),
    'postmaster', pg_postmaster_start_time());`)) as {pid: number; role: string; io: string; postmaster: string};
  assert.equal(facts.role, 'fukulow_app');
  assert.equal(facts.io, io ? 'on' : 'off');
  assert.ok(Number.isSafeInteger(facts.pid) && facts.pid > 0);
  return facts;
}

export async function runBlock<V extends Cell['variant'] | JointCell['variant']>(fixture: Fixture,
  pages: Pick<Pages, 'V1'> & Record<V, string>, cell: Pick<Cell, 'p1394'> & {variant: V}, datum: CensusQuery,
  block: 'P' | 'A' | 'T', warmSelection: boolean, checkBackend: (postmaster: string) => void, joint = false) {
  const measure = async (query: Query) => {
    const {pid, postmaster} = await ready(query, block !== 'P');
    checkBackend(postmaster);
    const exec = execute(fixture, datum.scope, datum.tokens, datum.ranked, cell.variant, datum.chosen[16384]);
    const production: Sample[] = [];
    const warmOff: Sample[] = [];
    let warmOn: Sample | undefined;
    let cold: Sample | undefined;
    let selection: Sample | undefined;
    const timeout = block === 'P' ? 'production' : block === 'T' ? 'guard' : 'none';
    const v4 = cell.variant === 'V4';
    const prep = prepare(pages[cell.variant], cell.variant);
    if (block === 'P') {
      for (let n = 0; n < productionPerCycle; n++) {
        production.push(await take(query, fixture, exec, timeout, pid, undefined, n === 0 ? prep : '', v4));
      }
    } else {
      cold = await take(query, fixture, exec, timeout, pid, {timing: true}, prep, v4, joint);
    }
    if (block === 'T' || block === 'P' && cell.p1394) {
      const count = block === 'T' ? samples.T.warmOff : samples.P.quartetWarmOff;
      for (let n = 0; n < count; n++) warmOff.push(await take(query, fixture, exec, timeout, pid, {timing: false}, '', v4, joint));
      if (block === 'T' || !joint) warmOn = await take(query, fixture, exec, timeout, pid, {timing: true}, '', v4, joint);
    }
    const prepared = await preparedFacts(query);
    if (block === 'A' && warmSelection) {
      await query(`DEALLOCATE diag_page;
${prepare(selectionSql(pages, 'V1'), 'V1')}`);
      selection = await take(query, fixture,
        execute(fixture, datum.scope, datum.tokens, datum.ranked, 'V1'), 'none', pid, {timing: true, standalone: true});
    }
    return {production, warmOff, warmOn, cold, selection, postmaster, prepared};
  };
  const {result, dockerExecWallMs} = await withPsql(fixture, async query => {
    try {
      return await measure(query);
    } catch (error) {
      // Verify the psql exit before letting the caller exclude V4.
      if (error instanceof V4SqlError) return error;
      throw error;
    }
  });
  if (result instanceof V4SqlError) throw result;
  return {result, dockerExecWallMs};
}
export type Block = Awaited<ReturnType<typeof runBlock>>;

export async function standalone(fixture: Fixture, pages: Pages, datum: CensusQuery) {
  return withPsql(fixture, async query => {
    const {pid, postmaster} = await ready(query, true);
    await query(prepare(selectionSql(pages, 'V1'), 'V1'));
    const sample = await take(query, fixture, execute(fixture, datum.scope, datum.tokens, datum.ranked, 'V1'),
      'none', pid, {timing: true, standalone: true});
    return {sample, postmaster, prepared: await preparedFacts(query)};
  });
}

async function preparedFacts(query: Query) {
  return JSON.parse(await query(`SELECT json_build_object('generic', generic_plans, 'custom', custom_plans)
    FROM pg_prepared_statements WHERE name='diag_page';`)) as {generic: number; custom: number};
}
