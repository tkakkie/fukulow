import { timingDistribution } from './aggregate.ts';
import { config, replayEndpoints, routes, targets, timingPlan } from './plan.ts';
import { fmt, table } from './report.ts';
import { caseLabel, type TimingRow } from './timing-join.ts';

const phases = {
  clientTtfbMs: 'Client TTFB', clientMs: 'Client total', clientToProxyMs: 'Client→proxy',
  proxyToCaddyMs: 'Proxy→Caddy', caddyToAppMs: 'Caddy→app', directToAppMs: 'Direct→app',
  appMs: 'App', poolWaitMs: 'Pool wait', holdMs: 'Hold', appOtherMs: 'App other', remainderMs: 'Remainder',
} as const;
const metrics = Object.keys(phases) as Array<keyof typeof phases>;
const distributions = (rows: Array<Partial<Pick<TimingRow, keyof typeof phases>>>) =>
  Object.fromEntries(metrics.map((key) =>
    [key, timingDistribution(rows.flatMap((row) => row[key] === undefined ? [] : [row[key]]))]));

export function timingReport(rows: TimingRow[]) {
  const scored = rows.filter(({ warmup }) => !warmup);
  const main = scored.filter(({ timing }) => timing);
  const matched = scored.filter(({ joined }) => joined);
  const forCase = (key: string, timing = 1) =>
    matched.filter((row) => row.timing === timing && row.case === key);
  const cases = timingPlan().filter(({ timing }) => timing === 'on').flatMap((set) =>
    replayEndpoints(set).map((endpoint) => {
      const key = caseLabel(set, endpoint);
      const joined = forCase(key);
      return { case: key, n: joined.length, unjoined: main.filter((row) => row.case === key && !row.joined).length,
        metrics: distributions(joined) };
    }));
  const parallelDeltas = routes.flatMap((route) => targets.flatMap((target) => (['L', 'T'] as const).map((endpoint) => {
    const isolated = new Map(forCase(`${route}/${target}/isolated/${endpoint}`).map((row) => [row.round, row]));
    const pairs = forCase(`${route}/${target}/parallel/${endpoint}`).flatMap((row) => {
      const base = isolated.get(row.round);
      return base ? [Object.fromEntries(metrics.flatMap((key) => {
        const after = row[key];
        const before = base[key];
        return after === undefined || before === undefined ? [] : [[key, after - before] as const];
      }))] : [];
    });
    return { case: `${route}/${target}/${endpoint}`, n: pairs.length, metrics: distributions(pairs) };
  })));
  const overheadCases = routes.flatMap((route) => targets.flatMap((target) => [
    ...['startup', 'L', 'T', 'L+T'].map((group) => ({ prefix: `${route}/${target}/isolated`, group })),
    ...(target === 'caddy' ? ['L', 'T', 'L+T'].map((group) => ({ prefix: `${route}/${target}/parallel`, group })) : []),
  ]));
  const overhead = overheadCases.map(({ prefix, group }) => {
    const perRound = (timing: number) => {
      const requests = (endpoint: string) => forCase(`${prefix}/${endpoint}`, timing);
      if (group !== 'L+T') return new Map(requests(group).map((row) => [row.round, row]));
      const combine = prefix.endsWith('/parallel') ? Math.max : (l: number, t: number) => l + t;
      const t = new Map(requests('T').map((row) => [row.round, row]));
      return new Map(requests('L').flatMap((row) => {
        const pair = t.get(row.round);
        return pair ? [[row.round, {
          clientTtfbMs: combine(row.clientTtfbMs, pair.clientTtfbMs),
          clientMs: combine(row.clientMs, pair.clientMs),
        }] as const] : [];
      }));
    };
    const off = perRound(0);
    const pairs = [...perRound(1)].flatMap(([round, on]) => {
      const base = off.get(round);
      return base ? [{ on, off: base }] : [];
    });
    return {
      case: `${prefix}/${group}`, n: pairs.length,
      metrics: (['clientTtfbMs', 'clientMs'] as const).map((metric) => ({
        metric,
        off: timingDistribution(pairs.map((pair) => pair.off[metric])),
        on: timingDistribution(pairs.map((pair) => pair.on[metric])),
        delta: timingDistribution(pairs.map((pair) => pair.on[metric] - pair.off[metric])),
      })),
    };
  });
  const expected = cases.length * config.samples;
  return { expected, observed: main.length, unjoined: main.filter(({ joined }) => !joined).length,
    cases, parallelDeltas, overhead };
}

export function timingMarkdown(report: ReturnType<typeof timingReport>) {
  const format = (value: ReturnType<typeof timingDistribution>) => value === null ? '—' :
    [value.p50, value.p90, value.mean].map(fmt).join(' / ');
  return [
    `Scored timing requests joined: ${report.observed - report.unjoined}/${report.expected}. Unjoined: ${report.unjoined}. Missing: ${report.expected - report.observed}.`,
    'Timing values are milliseconds (p50 / p90 / mean). Per request, app time is pool wait + hold + app other.',
    '## Per-request split',
    table(['Case', 'N', 'Unjoined', ...Object.values(phases)], report.cases.map((row) =>
      [row.case, row.n, row.unjoined, ...metrics.map((key) => format(row.metrics[key]))])),
    '## Paired parallel − isolated',
    table(['Case', 'N', ...Object.values(phases)], report.parallelDeltas.map((row) =>
      [row.case, row.n, ...metrics.map((key) => format(row.metrics[key]))])),
    '## Report-only timing overhead',
    'In each round, isolated L+T sums the two request durations. Parallel L+T takes the longer request duration for each metric.',
    table(['Case', 'N', 'Metric', 'Off', 'On', 'On − off'], report.overhead.flatMap((row) =>
      row.metrics.map((metric) => [row.case, row.n, phases[metric.metric],
        format(metric.off), format(metric.on), format(metric.delta)]))),
  ].join('\n\n');
}
