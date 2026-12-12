import { isDeepStrictEqual } from 'node:util';
import { noControl, type CControl } from './c-control.ts';
import { cLimits, cProbeTransactions } from './c-limits.ts';
import type { Database, Session } from './database.ts';
import { enableFrontierTracking } from './frontier-evidence.ts';
import { accessChannelCount } from './paired-rules.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { assertRoute, frontier, historicalPairs, routeSql, useSnapshot, type CPoint, type Route } from './c-fixture.ts';
import { begin, member, mutation, org, revoke } from './sql.ts';
import { beginPhase, positionTables, requireWriterWal, type RowStats } from './c-accounting.ts';
import type { RecordFailure } from './c-fail-fast.ts';
import { explainWriter } from './c-nested-writer.ts';
import { documents, type Plan } from './plans.ts';
import { plannerDefaultsSql, requireAnalyzedPlan, requirePlannerDefaults } from './c-plan-review.ts';

export function switchState(db: Database, name: string, enabled: boolean) {
  const state = JSON.parse(db.sql(`SELECT json_build_object('fixture',count(*) FILTER (WHERE organization_id=${org}),
    'other',count(*) FILTER (WHERE organization_id<>${org})) FROM public.unread_snapshot_enabled;`, name)) as {
    fixture: number; other: number;
  };
  if (state.fixture !== Number(enabled) || state.other !== 0) throw new Error(`wrong switch state in ${name}`);
  return state;
}

const initializer = 'public.unread_snapshot_initialize(uuid,uuid,bigint)';
const derivation = 'public.unread_position_ordinals()';
const snapshots = ['unread_snapshots', 'unread_snapshot_totals', 'unread_snapshot_own'];
export function proveAcl(db: Database, name: string, fail?: RecordFailure) {
  const tables = snapshots.map(t => `'public.${t}'`).join(',');
  const execute = (fn: string) => `has_function_privilege('fukulow_app','public.${fn}','EXECUTE')`;
  const acl = JSON.parse(db.sql(`
SELECT json_build_object(
  'switchOwner', (SELECT relowner=current_user::regrole FROM pg_class WHERE oid='public.unread_snapshot_enabled'::regclass),
  'switchAny',has_any_column_privilege('fukulow_app','public.unread_snapshot_enabled','SELECT,INSERT,UPDATE,REFERENCES')
    OR has_table_privilege('fukulow_app','public.unread_snapshot_enabled','DELETE,TRUNCATE,TRIGGER'),
  'switchPublic', EXISTS (
    SELECT FROM pg_class c CROSS JOIN LATERAL aclexplode(COALESCE(c.relacl,acldefault('r',c.relowner))) a
    WHERE c.oid='public.unread_snapshot_enabled'::regclass AND a.grantee=0),
  'snapshotSelect', (SELECT bool_and(has_table_privilege('fukulow_app',t,'SELECT')) FROM unnest(ARRAY[${tables}]) t),
  'snapshotWrite', (SELECT bool_or(has_any_column_privilege('fukulow_app',t,'INSERT,UPDATE,REFERENCES')
    OR has_table_privilege('fukulow_app',t,'DELETE,TRUNCATE,TRIGGER')) FROM unnest(ARRAY[${tables}]) t),
  'pointerWrite',has_column_privilege('fukulow_app','public.channel_read_positions','snapshot_id','INSERT,UPDATE')
    OR has_column_privilege('fukulow_app','public.channel_read_positions','snapshot_has_own','INSERT,UPDATE'),
  'initializer',has_function_privilege('fukulow_app','${initializer}','EXECUTE'),
  'convert',${execute('unread_snapshot_convert(uuid,uuid,uuid)')},
  'gc',${execute('unread_snapshot_gc(uuid,uuid,bigint,uuid)')},
  'gcDiscovery',${execute('unread_snapshot_gc_organization(uuid)')},
  'rls',(SELECT bool_and(relrowsecurity) FROM pg_class WHERE oid::regclass::text=ANY(ARRAY[
    'unread_snapshot_enabled',${snapshots.map(t => `'${t}'`).join(',')}]))
); `, name));
  const expected = { switchOwner: true, switchAny: false, switchPublic: false, snapshotSelect: true,
    snapshotWrite: false, pointerWrite: false, initializer: false, convert: false, gc: true, gcDiscovery: true, rls: true };
  if (!acl || Object.keys(expected).some(key => typeof acl[key] !== 'boolean')) throw new Error('missing or partial snapshot ACL proof');
  if (!isDeepStrictEqual(acl, expected)) {
    if (fail) fail('snapshot ACL or RLS proof failed', { acl, expected });
    throw new Error(`snapshot ACL proof failed: ${JSON.stringify(acl)}`);
  }
  return acl;
}

export const initializerCounters = `SELECT json_build_object(
  'initialize',COALESCE(pg_stat_get_function_calls('${initializer}'::regprocedure),0),
  'ordinals',COALESCE(pg_stat_get_function_calls('${derivation}'::regprocedure),0));`;
type Counters = { initialize: number; ordinals: number };
export function assertInitializer(p: CPoint, enabled: boolean, before: Counters, after: Counters) {
  const invoked = after.initialize - before.initialize;
  const ordinals = after.ordinals - before.ordinals;
  const parents = p.operation === 'public' ? p.members : accessChannelCount(p);
  const shared = useSnapshot(p, enabled);
  // The Eager BEFORE INSERT trigger can also run on an already admitted parent
  // before ON CONFLICT discards the row.
  if (invoked !== Number(enabled && p.operation === 'public')
      || !Number.isSafeInteger(ordinals) || (shared ? ordinals !== parents : ordinals < parents * (1 + p.topics))) {
    throw new Error(`unexpected initializer path: calls=${invoked}, position derivations=${ordinals}`);
  }
}

export async function proveInitializer(db: Database, name: string, seed: string, p: CPoint, enabled: boolean,
    control: CControl = noControl, fail?: RecordFailure) {
  control.stage('initializer-clone');
  db.clone(name, seed);
  try {
    return await proveInitializerOnClone(db, name, p, enabled, control, fail);
  } catch (error) {
    control.abort(error);
    throw error;
  } finally {
    control.stage('initializer-cleanup');
    db.drop(name);
  }
}

export interface InitializerMargin {
  trackFunctions: string;
  statementCapMs: number;
  roundTripMs: number;
  remainingLowerBoundMs: number;
}

export async function proveInitializerOnClone(db: Database, name: string, p: CPoint, enabled: boolean,
    control: CControl = noControl, fail?: RecordFailure, recordMargin?: (margin: InitializerMargin) => void) {
  control.stage('initializer-setup');
  const state = switchState(db, name, enabled);
  enableFrontierTracking(db, name);
  const session = db.open(name);
  const observer = db.open(name, 'postgres');
  try {
    requirePlannerDefaults(await session.query(plannerDefaultsSql));
    const role = await captureRuntimeRole(session, 'untimedInitializer', 'pl');
    const before = JSON.parse(db.sql(initializerCounters, name)) as Counters;
    control.stage('initializer-access');
    const tx = cProbeTransactions(p);
    const statements = p.operation === 'regrant' ? [revoke.replace(/;$/, ''), mutation(p)] : [mutation(p)];
    const finish = await beginPhase(session, observer);
    const explain = statements.map(explainWriter).join('\n');
    const runAccess = async () => {
      if (!recordMargin) return session.query(`${tx.access}${explain} ${tx.endAccess} COMMIT;`);
      if (!tx.accessStatementSetting || statements.length !== 1) throw new Error('initializer margin requires one dense access statement');
      await session.query(tx.access);
      const statementCapMs = cLimits.sql.denseAccess.statement;
      const configuredMs = Number(await session.query("SELECT setting FROM pg_settings WHERE name='statement_timeout' AND unit='ms';"));
      if (configuredMs !== statementCapMs) throw new Error('unexpected initializer access statement cap');
      // The round trip includes result transfer, so the remaining margin is a lower bound.
      const started = performance.now();
      const result = await session.query(explain);
      const roundTripMs = performance.now() - started;
      await session.query(`${tx.endAccess} COMMIT;`);
      recordMargin({ trackFunctions: role.trackFunctions, statementCapMs, roundTripMs, remainingLowerBoundMs: statementCapMs - roundTripMs });
      return result;
    };
    const rawAccess = await runAccess();
    if (recordMargin) control.stage('initializer-access-output');
    const raw = documents(rawAccess);
    if (raw.length !== statements.length || raw.some(doc => !Array.isArray(doc) || doc.length !== 1)) {
      throw new Error('missing or partial initializer writer plans');
    }
    const plans = raw.map(doc => [requireAnalyzedPlan((doc as Plan[])[0], 'initializer access')]);
    control.evidence({ plan: plans.at(-1) });
    const writer = await finish();
    requireWriterWal(writer.writerWal, 'initializer');
    control.stage('initializer-oracle');
    const after = JSON.parse(db.sql(initializerCounters, name)) as Counters;
    if (![before, after].every(c => c && [c.initialize, c.ordinals].every(n => Number.isSafeInteger(n) && n >= 0))) {
      throw new Error('missing initializer or ordinal counters');
    }
    try { assertInitializer(p, enabled, before, after); }
    catch (error) { if (fail) fail(error instanceof Error ? error.message : String(error), { before, after }); throw error; }
    const route = await captureRoute(session, p, enabled, fail);
    const recount = JSON.parse(await session.query(`${begin}
SELECT coalesce(json_agg(q),'[]') FROM (SELECT * FROM message_counts_check(${org}) LIMIT 20) q; COMMIT;`));
    if (!Array.isArray(recount)) throw new Error('missing A3/inherited recount');
    if (recount.length) {
      if (fail) fail('A3/inherited recount differs', { recount });
      throw new Error(`A3/inherited recount differs: ${JSON.stringify(recount)}`);
    }
    const foreignScope = await session.query(`BEGIN;
DO $$ BEGIN PERFORM set_config('fukulow.organization_id',md5('foreign')::text,true); END $$;
SELECT (SELECT count(*) FROM unread_snapshots WHERE organization_id=${org}) +
       (SELECT count(*) FROM unread_snapshot_totals WHERE organization_id=${org}) +
       (SELECT count(*) FROM unread_snapshot_own WHERE organization_id=${org});
COMMIT;`);
    if (!/^\d+$/.test(foreignScope)) throw new Error('missing foreign-scope denial result');
    if (foreignScope !== '0') {
      if (fail) fail('snapshot RLS exposed another Organization', { foreignScope });
      throw new Error('snapshot RLS exposed another Organization');
    }
    verifyAccessRows(p, enabled, writer.rows, fail);
    const scope = fail && verifyPositionScope(db, name, fail);
    return { state, role, before, after, route, recount, foreignScope, statements, plans, writer, scope };
  } finally {
    await Promise.allSettled([session.close(), observer.close()]);
  }
}

export function verifyRoute(p: CPoint, enabled: boolean, route: Route, fail?: RecordFailure) {
  if (!route || !(['pointers', 'headers', 'totals', 'own', 'admitted', 'explicit', 'density'] as const)
    .every(key => Number.isSafeInteger(route[key]) && route[key] >= 0)) throw new Error('missing or partial route evidence');
  try { assertRoute(p, enabled, route); }
  catch (error) { if (fail) fail(error instanceof Error ? error.message : String(error), { route }); throw error; }
}

export async function captureRoute(session: Pick<Session, 'query'>, p: CPoint, enabled: boolean, fail?: RecordFailure) {
  const route: Route = JSON.parse(await session.query(`${begin}${routeSql(p)} COMMIT;`));
  verifyRoute(p, enabled, route, fail);
  return { expected: useSnapshot(p, enabled) ? 'snapshot' : 'eager', ...route };
}

export function verifyAccessRows(p: CPoint, enabled: boolean, rows: RowStats, fail?: RecordFailure) {
  const affected = p.operation === 'public' ? p.members : accessChannelCount(p);
  const shared = useSnapshot(p, enabled);
  const expected = [affected, shared ? 0 : affected * p.topics, Number(shared), shared ? p.topics : 0,
    shared ? historicalPairs(p) : 0];
  for (const [i, table] of positionTables.entries()) {
    if (!rows?.[table] || !(['insert', 'update', 'delete'] as const)
      .every(key => Number.isSafeInteger(rows[table][key]) && rows[table][key] >= 0)) {
      throw new Error(`missing or invalid committed counts for ${table}`);
    }
    const wanted = { insert: expected[i], update: 0, delete: p.operation === 'regrant' ? expected[i] : 0 };
    if (!isDeepStrictEqual(rows[table], wanted)) {
      const reason = `unexpected access rows for ${table}: ${JSON.stringify(rows[table])} expected ${JSON.stringify(wanted)}`;
      if (fail) fail(reason, { rows });
      throw new Error(reason);
    }
  }
}

export async function verifyFrontier(session: Session, p: CPoint, fail?: RecordFailure) {
  const result = JSON.parse(await session.query(`${begin}
SELECT json_build_object('parents',count(*),'atFrontier',count(*) FILTER (WHERE initial_seq=${frontier(p)}))
FROM channel_read_positions WHERE organization_id=${org} AND member_id=${member}; COMMIT;`));
  if (!result || ![result.parents, result.atFrontier].every(n => Number.isSafeInteger(n) && n >= 0)) {
    throw new Error('missing grant-time frontier evidence');
  }
  if (result.parents !== accessChannelCount(p) || result.atFrontier !== result.parents) {
    const reason = `unexpected grant-time parents ${JSON.stringify(result)}`;
    if (fail) fail(reason, { result });
    throw new Error(reason);
  }
}

export function verifyPositionScope(db: Pick<Database, 'sql'>, name: string, fail: RecordFailure) {
  const result = JSON.parse(db.sql(`SELECT json_build_array(${positionTables.map(table =>
    `EXISTS(SELECT FROM public.${table} WHERE organization_id<${org}) OR
     EXISTS(SELECT FROM public.${table} WHERE organization_id>${org})`).join(',')});`, name));
  if (!Array.isArray(result) || result.length !== positionTables.length ||
      [...result].some(n => typeof n !== 'boolean')) throw new Error('missing position scope evidence');
  if (result.some(Boolean)) fail('position writes outside the fixture Organization', { tables: positionTables, result });
  return result;
}
