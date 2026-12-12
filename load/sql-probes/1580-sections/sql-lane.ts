import type { Stack } from '../../slice5/stack.ts';
import type { VerifyPlacement } from '../../slice5/ubuntu-placement.ts';
import { nodeTypes, pgOptions, psql } from '../1579-channel-list/sql-lane.ts';
import { latency } from '../1579-channel-list/stats.ts';
import type { Measure } from '../1579-channel-list/host.ts';
import type { Workload } from '../1579-channel-list/options.ts';
import { bench, type Artifacts } from '../519-unread-counts/counts-explain-bench.ts';
import { percentiles, type Explain } from '../519-unread-counts/counts-explain-plan.ts';
import { checkRole, roleCheck, serialBlocks } from '../519-unread-counts/counts-explain-sql.ts';
import { timings } from '../519-unread-counts/probe.ts';
import type { Captured } from './capture.ts';
import { replay, serialScript } from './replay.ts';

const validTime = (ms: number) => Number.isFinite(ms) && ms >= 0;
const total = (samples: number[]) => samples.reduce((sum, value) => sum + value, 0);

export function parseSerial(output: string, captured: Captured, runs: number, channels: string[]) {
  const { queries } = captured;
  const warm = serialBlocks(output, 'WARM');
  const returned = warm[0]?.split('\n').slice(-channels.length).map(row => row.split('|')[0]);
  if (warm.length !== 1 || returned?.join(',') !== channels.join(','))
    throw new Error('Warm-up layout SQL returned different Channels');
  const plain = serialBlocks(output, 'PLAIN').map(timings);
  const plans = serialBlocks(output, 'PLAN').map(block => ({
    plan: (JSON.parse(block.replace(/^Time: .*$/m, '')) as Explain[])[0], ms: timings(block)[0],
  }));
  const prepared = JSON.parse(serialBlocks(output, 'PREPARED')[0]) as { name: string; generic_plans: number; custom_plans: number }[];
  if (plain.length !== runs || plain.some(row => row.length !== queries.length + 2 || !row.every(validTime)) ||
    plans.length !== runs * queries.length ||
    plans.some(p => !p.plan?.Plan || !validTime(p.ms) || !validTime(p.plan['Execution Time'])) ||
    prepared?.length !== queries.length || prepared.some(row => row.generic_plans + row.custom_plans !== 1 + 2 * runs))
    throw new Error('Layout serial sampling or prepared counts differ');
  const plainSamples = plain.map(total);
  const { median } = percentiles(plainSamples);
  const statements = queries.map(({ sql }, index) => {
    const explained = plans.filter((_, i) => i % queries.length === index);
    const plainMs = plain.map(row => row[index + 1]);
    const explainMs = explained.map(p => p.ms);
    return {
      sql, plainMs, plain: latency(plainMs), explainMs, explain: latency(explainMs), plans: explained,
      execution: latency(explained.map(p => p.plan['Execution Time'])),
      sharedHitBlocks: explained.map(p => Number(p.plan.Plan['Shared Hit Blocks'] ?? 0)),
      sharedReadBlocks: explained.map(p => Number(p.plan.Plan['Shared Read Blocks'] ?? 0)),
      nodeTypes: [...new Set(explained.flatMap(p => nodeTypes(p.plan.Plan)))].sort(),
    };
  });
  return { plainSamples, plain: { ...latency(plainSamples), p50: median }, statements, prepared,
    boundaries: { begin: latency(plain.map(row => row[0])), rollback: latency(plain.map(row => row.at(-1)!)) } };
}

export async function sqlLane(stack: Stack, captured: Captured, pgImage: string, scratch: string, channels: string[],
  relations: string[], plan: Workload, artifacts: Artifacts, scope: string, signal: AbortSignal, measure: Measure, verify?: VerifyPlacement) {
  const script = replay(captured);
  const organization = captured.queries[0].args[0];
  const { stdout } = await psql(stack, `${script.prepare}
${script.plain[0]}
${script.plain[1]}
${roleCheck(organization, relations)}
SELECT json_object_agg(name, setting ORDER BY name) FROM pg_settings;
${script.plain.at(-1)}
SELECT fukulow_current_org() IS NULL AND NOT EXISTS (SELECT 1 FROM channels);
`, signal);
  const [localized, role, settings, cleared] = stdout.trim().split('\n');
  const state = checkRole(role, organization, relations);
  if (localized !== organization || cleared !== 't' || state.planCacheMode !== 'auto')
    throw new Error('Organization context, RLS or plan_cache_mode check failed');
  artifacts.json('postgres.json', { ...JSON.parse(settings), role: state, organizationContextCleared: true });

  const serial = serialScript(script, plan.sqlPairs);
  artifacts.text('serial.sql', serial);
  const output = await measure('sql-serial', () => psql(stack, serial, signal));
  artifacts.text('serial.log', output.stdout);
  const results = parseSerial(output.stdout, captured, plan.sqlPairs, channels);
  artifacts.json('plans.json', results);
  const levels = await bench(stack, pgImage, scratch, script, plan.seconds, artifacts, signal, verify, { pgOptions, measure, scope });
  return { serial: results, levels, roleChecked: true };
}
