import { isDeepStrictEqual } from 'node:util';
import { noControl, type CControl } from './c-control.ts';
import { cProbeTransactions } from './c-limits.ts';
import type { Database, Session } from './database.ts';
import { enableFrontierTracking } from './frontier-evidence.ts';
import { accessChannelCount } from './paired-rules.ts';
import { captureRuntimeRole } from './runtime-role.ts';
import { assertRoute, frontier, historicalPairs, routeSql, useSnapshot, type CPoint } from './c-fixture.ts';
import { accessMutation, begin, member, org } from './sql.ts';
import { positionTables, type RowStats } from './c-accounting.ts';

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
export function proveAcl(db: Database, name: string) {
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
  if (!isDeepStrictEqual(acl, expected)) throw new Error(`snapshot ACL proof failed: ${JSON.stringify(acl)}`);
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
    control: CControl = noControl) {
  control.stage('initializer-clone');
  db.clone(name, seed);
  try {
    return await proveInitializerOnClone(db, name, p, enabled, control);
  } catch (error) {
    control.abort(error);
    throw error;
  } finally {
    control.stage('initializer-cleanup');
    db.drop(name);
  }
}

export async function proveInitializerOnClone(db: Database, name: string, p: CPoint, enabled: boolean,
    control: CControl = noControl) {
  control.stage('initializer-setup');
  const state = switchState(db, name, enabled);
  enableFrontierTracking(db, name);
  const session = db.open(name);
  try {
    const role = await captureRuntimeRole(session, 'untimedInitializer', 'pl');
    const before = JSON.parse(db.sql(initializerCounters, name)) as Counters;
    control.stage('initializer-access');
    const tx = cProbeTransactions(p);
    await session.query(`${tx.access}${accessMutation(p)}; ${tx.endAccess} COMMIT; SELECT pg_stat_force_next_flush();`);
    control.stage('initializer-oracle');
    const after = JSON.parse(db.sql(initializerCounters, name)) as Counters;
    assertInitializer(p, enabled, before, after);
    const route = await captureRoute(session, p, enabled);
    const recount = JSON.parse(await session.query(`${begin}
SELECT coalesce(json_agg(q),'[]') FROM (SELECT * FROM message_counts_check(${org}) LIMIT 20) q; COMMIT;`));
    if (recount.length) throw new Error(`A3/inherited recount differs: ${JSON.stringify(recount)}`);
    const foreignScope = await session.query(`BEGIN;
DO $$ BEGIN PERFORM set_config('fukulow.organization_id',md5('foreign')::text,true); END $$;
SELECT (SELECT count(*) FROM unread_snapshots WHERE organization_id=${org}) +
       (SELECT count(*) FROM unread_snapshot_totals WHERE organization_id=${org}) +
       (SELECT count(*) FROM unread_snapshot_own WHERE organization_id=${org});
COMMIT;`);
    if (foreignScope !== '0') throw new Error('snapshot RLS exposed another Organization');
    return { state, role, before, after, route, recount, foreignScope };
  } finally {
    await session.close();
  }
}

export async function captureRoute(session: Session, p: CPoint, enabled: boolean) {
  const route = JSON.parse(await session.query(`${begin}${routeSql(p)} COMMIT;`));
  assertRoute(p, enabled, route);
  return { expected: useSnapshot(p, enabled) ? 'snapshot' : 'eager', ...route };
}

export function verifyAccessRows(p: CPoint, enabled: boolean, rows: RowStats) {
  const affected = p.operation === 'public' ? p.members : accessChannelCount(p);
  const shared = useSnapshot(p, enabled);
  const expected = [affected, shared ? 0 : affected * p.topics, Number(shared), shared ? p.topics : 0,
    shared ? historicalPairs(p) : 0];
  for (const [i, table] of positionTables.entries()) {
    const wanted = { insert: expected[i], update: 0, delete: p.operation === 'regrant' ? expected[i] : 0 };
    if (!isDeepStrictEqual(rows[table], wanted)) {
      throw new Error(`unexpected access rows for ${table}: ${JSON.stringify(rows[table])} expected ${JSON.stringify(wanted)}`);
    }
  }
}

export async function verifyFrontier(session: Session, p: CPoint) {
  const result = JSON.parse(await session.query(`${begin}
SELECT json_build_object('parents',count(*),'atFrontier',count(*) FILTER (WHERE initial_seq=${frontier(p)}))
FROM channel_read_positions WHERE organization_id=${org} AND member_id=${member}; COMMIT;`));
  if (result.parents !== accessChannelCount(p) || result.atFrontier !== result.parents) {
    throw new Error(`unexpected grant-time parents ${JSON.stringify(result)}`);
  }
}
