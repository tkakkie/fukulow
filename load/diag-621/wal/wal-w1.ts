import { isDeepStrictEqual } from 'node:util';
import { prepare, planFacts } from '../../search-engines/d3r/engine.ts';
import { begin, genericPlan, productionPath, searchTimeout } from '../../search-engines/d3r/path.ts';
import { withSession } from '../../search-engines/d3r/session.ts';
import { searchTables } from '../../search-engines/d3r/rls.ts';
import { literal } from '../../search-engines/seed.ts';
import { uuidPattern } from '../../sql-probes/515-send/client.ts';
import { restoredRowCounts, withWalFixture, type RestoreOptions } from './wal-fixture.ts';
import type { walInputs } from './wal-inputs.ts';
import { prepareWalArm } from './wal-options.ts';

export type W1Case = { organization: string; channels: string[]; candidates: string[]; tokens: string[];
  beforeAt: string; beforeId: string; pageSize: number };

export function validateW1Case(test: unknown): W1Case {
  const invalid = 'INVALID #1303 W1 page parameters';
  if (test === null || typeof test !== 'object') throw new Error(invalid);
  const { organization, channels, candidates, tokens, beforeAt, beforeId, pageSize } = test as Record<string, unknown>;
  const isUuid = (value: unknown) => typeof value === 'string' && uuidPattern.test(value);
  if (![organization, beforeId].every(isUuid) ||
      !Array.isArray(channels) || !channels.length || !channels.every(isUuid) ||
      ![candidates, tokens].every(list => Array.isArray(list) && list.length && list.every(s => typeof s === 'string' && s.length)) ||
      typeof beforeAt !== 'string' || !beforeAt || typeof pageSize !== 'number' || !Number.isSafeInteger(pageSize) || pageSize <= 0)
    throw new Error(invalid);
  return test as W1Case;
}

function sqlArguments({ organization, channels, candidates, tokens, beforeAt, beforeId, pageSize }: W1Case) {
  const array = (values: string[]) => `ARRAY[${values.map(literal).join(',')}]::text[]`;
  return [literal(organization), literal(`{${channels.join(',')}}`), array(candidates), array(tokens),
    literal(beforeAt), literal(beforeId), pageSize].join(', ');
}

type PlanNode = Record<string, unknown> & { Plans?: PlanNode[] };
const workKeys = ['Actual Rows', 'Actual Loops', 'Rows Removed by Filter', 'Rows Removed by Index Recheck',
  'Rows Removed by Join Filter', 'Heap Fetches', 'Index Searches'] as const;
const shapeKeys = ['Node Type', 'Strategy', 'Operation', 'Parent Relationship', 'Join Type', 'Subplan Name',
  'Relation Name', 'Alias', 'Index Name', 'Index Cond', 'Filter', 'Join Filter', 'Scan Direction', 'Sort Key',
  'Sort Method', 'Group Key', 'Hash Cond', 'Merge Cond', 'Recheck Cond', 'Output'];

export function w1PlanFacts(plan: PlanNode): unknown {
  return {
    shape: Object.fromEntries(shapeKeys.filter(key => key in plan).map(key => [key, plan[key]])),
    counters: Object.fromEntries(workKeys.filter(key => key in plan).map(key => [key, plan[key]])),
    children: (plan.Plans ?? []).map(w1PlanFacts),
  };
}

export async function checkW1(input: NonNullable<Awaited<ReturnType<typeof walInputs>>['w1']>, restore: Omit<RestoreOptions, 'dump'>) {
  const test = validateW1Case(JSON.parse(input.caseJson));
  const args = sqlArguments(test);
  const { page, hashes } = productionPath();
  return withWalFixture({ ...restore, dump: input.dump }, async ({ container, db, owner, psql }) => {
    const restoredRows = await restoredRowCounts(psql);
    owner(`GRANT USAGE ON SCHEMA public TO fukulow_app;
      GRANT SELECT ON ${searchTables.map(table => `public.${table}`).join(', ')} TO fukulow_app;
      ANALYZE public.messages, public.message_search_terms;`);
    const run = () => withSession(container, db, true, async app => {
      const role = JSON.parse(await app(`${begin}
        SET LOCAL "fukulow.organization_id" = ${literal(test.organization)};
        ${searchTimeout}
        ${genericPlan}
        SELECT json_build_array(current_user, row_security_active('public.messages'),
          row_security_active('public.message_search_terms'));`));
      if (!isDeepStrictEqual(role, ['fukulow_app', true, true])) throw new Error('INVALID #1303 W1 app role or RLS');
      await app(prepare(page));
      const execute = `EXECUTE d3r_page(${args});`;
      const rows = await app(execute);
      const explain = JSON.parse(await app('EXPLAIN (ANALYZE, BUFFERS, SETTINGS, VERBOSE, TIMING OFF, FORMAT JSON) ' + execute));
      const prepared = JSON.parse(await app(`SELECT json_build_array(generic_plans, custom_plans)
        FROM pg_prepared_statements WHERE name = 'd3r_page';`));
      if (!isDeepStrictEqual(prepared, [2, 0])) throw new Error('INVALID #1303 W1 generic plan counters');
      await app('COMMIT;');
      return { role, rows, explain, prepared, ...planFacts(explain), facts: w1PlanFacts(explain[0].Plan) };
    });
    const baseline = await run();
    if (!baseline.searchIndex) throw new Error('INVALID #1303 W1 baseline did not execute the Search lookup index');
    restore.checkActive();
    prepareWalArm(owner, true);
    const withoutMaintenance = await run();
    const planAndCountersUnchanged = isDeepStrictEqual(baseline.facts, withoutMaintenance.facts);
    return { scenario: '#1303 W1', fixture: { dump: input.dump.identity, caseFile: input.caseFile, restoredRows },
      test, hashes, baseline, withoutMaintenance,
      planAndCountersUnchanged, returnedRowsUnchanged: baseline.rows === withoutMaintenance.rows,
      scope: 'Generic production page SQL under app RLS. Compare plan shape and logical work counters. Raw EXPLAIN includes cache buffers.' };
  });
}
