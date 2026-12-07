import assert from 'node:assert/strict';
import { searchTables } from '../d3r/rls.ts';
import { appSessionSettings } from '../manifest.ts';

// The pinned d3r check forbids the plan's jit=off.
export function verifyAppRls(app: (sql: string) => string) {
  const fixed = Object.keys(appSessionSettings).map(name => `'${name}'`).join(', ');
  const settings = JSON.parse(app(`SELECT json_object_agg(name, setting)
    FROM pg_settings WHERE name IN (${fixed});`)) as Record<string, string>;
  assert.deepEqual(settings, appSessionSettings, 'Frozen session settings mismatch');
  const plannerOverrides = JSON.parse(app(`SELECT coalesce(json_object_agg(name, setting), '{}')
    FROM pg_settings WHERE category LIKE 'Query Tuning%' AND setting IS DISTINCT FROM boot_val
      AND name NOT IN (${fixed});`)) as Record<string, string>;
  assert.deepEqual(plannerOverrides, {jit: 'off'}, 'Expected jit=off as the only app planner override');

  const role = app(`SELECT current_user, rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user;
    SELECT count(*) FROM pg_auth_members WHERE member=current_user::regrole;
    SELECT count(*) FROM pg_proc WHERE oid IN ('public.fukulow_search_terms(text)'::regprocedure,
      'public.fukulow_search_normalize(text)'::regprocedure) AND prosecdef;`);
  assert.equal(role, 'fukulow_app|f|f\n0\n0', 'd3r-diag app role settings differ');
  const relations = searchTables.map(table => `'public.${table}'::regclass`).join(', ');
  const tables = JSON.parse(app(`SELECT json_object_agg(c.relname,
    json_build_array(c.relrowsecurity, c.relforcerowsecurity, row_security_active(c.oid)))
    FROM pg_class c WHERE c.oid IN (${relations});`)) as Record<string, boolean[]>;
  assert.deepEqual(tables, Object.fromEntries(searchTables.map(table => [table, [true, true, true]])),
    'd3r-diag app table RLS settings differ');
  return {session: {settings, plannerOverrides}, role, tables};
}
