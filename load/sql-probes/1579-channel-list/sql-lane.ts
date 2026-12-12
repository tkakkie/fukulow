import type { Stack } from '../../slice5/stack.ts';
import type { VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { bench, exec, type Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import type { Explain } from '../519-unread-counts/counts-explain-plan.ts';
import { appOptions, appRole, checkRole, roleCheck, serialBlocks, serialSql } from '../519-unread-counts/counts-explain-sql.ts';
import { timings } from '../519-unread-counts/probe.ts';
import type { validateCapture } from './capture.ts';
import { listRelations } from './fixture.ts';
import type { Measure } from './host.ts';
import type { Workload } from './options.ts';
import { latency } from './stats.ts';

export const pgOptions = appOptions + ' -c plan_cache_mode=auto';

export function psql(stack: Stack, input: string, signal: AbortSignal) {
  const child = exec('docker', ['exec', '-i', '-e', 'PGPASSWORD', '-e', 'PGOPTIONS=' + pgOptions, '-e', 'LC_ALL=C',
    stack.db, 'psql', '-h', '127.0.0.1', '-XqAt', '-v', 'ON_ERROR_STOP=1', '-U', appRole, '-d', 'fukulow', '-f', '/dev/stdin'],
  { env: { ...process.env, PGPASSWORD: stack.env.LOAD_APP_PASSWORD }, signal, timeout: 120_000, maxBuffer: 32 * 1024 * 1024 });
  child.child.stdin!.on('error', () => {});
  child.child.stdin!.end(input);
  return child;
}

export function listReplay({ sql, args }: ReturnType<typeof validateCapture>) {
  const begin = `BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SELECT set_config('fukulow.organization_id', '${args[0]}', true);`;
  const prepare = 'PREPARE channel_list(uuid, uuid, bigint, boolean) AS\n' + sql + ';';
  const execute = 'EXECUTE channel_list(' + args.map(arg => "'" + arg + "'").join(', ') + ');';
  // Native pgbench :variables split repeated $n references. A per-session SQL PREPARE keeps the original parameter slots.
  const script = `${begin}
\\if :first
${prepare}
\\set first 0
\\endif
${execute}
COMMIT;
`;
  return { begin, prepare, execute, bench: script, bindings: ['-D', 'first=1'] };
}

export function nodeTypes(plan: Explain['Plan']): string[] {
  return [plan['Node Type'], ...(plan.Plans ?? []).flatMap(nodeTypes)];
}

export async function sqlLane(stack: Stack, captured: ReturnType<typeof validateCapture>, pgImage: string, scratch: string,
  channels: string[], plan: Workload, artifacts: Artifacts, scope: string, signal: AbortSignal, measure: Measure, verify?: VerifyPlacement) {
  const replay = listReplay(captured);
  const organization = captured.args[0];
  const { stdout } = await psql(stack, `${replay.begin}
${roleCheck(organization, listRelations)}
SELECT json_object_agg(name, setting ORDER BY name) FROM pg_settings;
COMMIT;
SELECT fukulow_current_org() IS NULL AND NOT EXISTS (SELECT 1 FROM channels);
`, signal);
  const [localized, role, settings, cleared] = stdout.trim().split('\n');
  const state = checkRole(role, organization, listRelations);
  if (localized !== organization || cleared !== 't' || state.planCacheMode !== 'auto')
    throw new Error('Organization context, RLS or plan_cache_mode check failed');
  artifacts.json('postgres.json', { ...JSON.parse(settings), role: state, organizationContextCleared: true });

  const output = await measure('sql-serial', () => psql(stack, serialSql(replay, plan.sqlPairs, 'channel_list'), signal));
  artifacts.text('serial.log', output.stdout);
  const warm = serialBlocks(output.stdout, 'WARM');
  if (warm.length !== 1 || warm[0].split('\n').map(line => line.split('|', 1)[0]).join(',') !== channels.join(','))
    throw new Error('Prepared list SQL returned different Channels during warm-up');
  const plain = serialBlocks(output.stdout, 'PLAIN').flatMap(timings);
  const plans = serialBlocks(output.stdout, 'PLAN').map(block => ({
    plan: (JSON.parse(block.replace(/^Time: .*$/m, '')) as Explain[])[0], ms: timings(block)[0],
  }));
  const prepared = JSON.parse(serialBlocks(output.stdout, 'PREPARED')[0]);
  if (plain.length !== plan.sqlPairs || plans.length !== plan.sqlPairs ||
    [...plain, ...plans.flatMap(row => [row.ms, row.plan?.['Execution Time']])].some(ms => !Number.isFinite(ms)) ||
    prepared.generic_plans + prepared.custom_plans < 1 + 2 * plan.sqlPairs)
    throw new Error('SQL serial sampling or prepared statement counts differ');
  artifacts.json('plans.json', { plans, plain, prepared });
  const serial = { plainSamples: plain, plain: latency(plain), explainSamples: plans.map(p => p.ms),
    explain: latency(plans.map(p => p.ms)), execution: latency(plans.map(p => p.plan['Execution Time'])), prepared,
    sharedHitBlocks: plans.map(p => Number(p.plan.Plan['Shared Hit Blocks'])),
    sharedReadBlocks: plans.map(p => Number(p.plan.Plan['Shared Read Blocks'])),
    nodeTypes: [...new Set(plans.flatMap(p => nodeTypes(p.plan.Plan)))].sort() };
  const levels = await bench(stack, pgImage, scratch, replay, plan.seconds, artifacts, signal, verify, { pgOptions, measure, scope });
  return { serial, levels };
}
