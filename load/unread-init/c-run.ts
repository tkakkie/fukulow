// Run from the worktree root. The paired-run.ts entry point retains D's historical verdict.
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { cHostGuard } from './c-claim.ts';
import { noControl } from './c-control.ts';
import { readExtensionPins } from './c-extension.ts';
import { cLimits } from './c-limits.ts';
import { cOptions } from './c-options.ts';
import { planEstimate } from './c-plan-estimate.ts';
import { rehearsalLabel } from './c-rehearsal.ts';
import { superviseC } from './c-supervisor.ts';
import { fullReadRepetitions, lookSchedule, pairedEstimate } from './paired-rules.ts';

const started = performance.now();
const argv = process.argv.slice(2);
const { args, cost, planOnly, rehearsal, points } = cOptions(argv);
if (args.estimate) {
  console.log(JSON.stringify(planOnly ? { points, planOnlyEstimate: planEstimate(points) }
    : { points, lookSchedule, originalWorkloadEstimate: pairedEstimate(points,
      lookSchedule[0].cumulativePairs, fullReadRepetitions), lifecycleEstimateExcluded: true }, null, 2));
  process.exit(0);
}

const sessionMs = rehearsal || args.tiny || planOnly ? cLimits.session.rehearsal
  : args.extend ? cLimits.session.extensionOverhead : cLimits.session.look1;
const command = (name: string, ...argv: string[]) => {
  const timeout = Math.floor(sessionMs - cLimits.session.cleanup - (performance.now() - started));
  if (timeout <= 0) throw new Error('C preflight reached the session deadline');
  return execFileSync(name, argv, { encoding: 'utf8', timeout, killSignal: 'SIGKILL' }).trim();
};
const repo = realpathSync(command('git', 'rev-parse', '--show-toplevel'));
if (realpathSync(process.cwd()) !== repo) throw new Error('run from the worktree root');
const common = dirname(realpathSync(command('git', 'rev-parse', '--git-common-dir')));
const revision = args.extend ? readExtensionPins(args.extend, command('git', 'rev-parse', 'HEAD'), args.revision).revision
  : args.revision ?? (rehearsal || args.tiny ? command('git', 'rev-parse', 'HEAD') : '');
// The rehearsal's checkout scan runs in the supervised worker along with database setup.
const dirty = rehearsal ? '' : command('git', 'status', '--short');
const pinnedNode = rehearsal ? '' : readFileSync('.node-version', 'utf8').trim();
if (!rehearsal && (!args.tiny || process.platform === 'linux') && (process.platform !== 'linux' || !/^[0-9a-f]{40}$/.test(revision) || dirty ||
    revision !== command('git', 'rev-parse', 'HEAD') || process.version !== `v${pinnedNode}`)) {
  throw new Error(`${cost ? 'cost diagnostic' : planOnly ? 'plan rehearsal' : args.tiny ? 'tiny rehearsal' : 'formal C'} requires the registered clean HEAD SHA on Ubuntu with pinned Node`);
}
const guard = cHostGuard([repo, common], !cost && process.platform === 'linux', cost ? {} : process.env);

if (!args.out) throw new Error('--out must name a fresh directory outside Git');
const out = resolve(args.out);
const outsideRepo = (path: string) => {
  if ([repo, common].some(root => path === root || path.startsWith(root + sep))) throw new Error('output must be outside Git');
};
outsideRepo(out);
mkdirSync(out, { recursive: true });
outsideRepo(realpathSync(out));
if (readdirSync(out).length) throw new Error('output directory must be empty');

const container = `fukulow-1330c-${process.pid}-${randomUUID().slice(0, 8)}`;
const capture = { repo, common, revision, dirty, pinnedNode, out, container, temp: join(tmpdir(), container),
  ...(rehearsal && { label: rehearsalLabel }) };
if (cost) {
  const { collectC } = await import('./c-collect.ts');
  let interrupted = false;
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => { interrupted = true; });
  await collectC(argv, capture, { ...guard, check() {
    if (interrupted) throw new Error('interrupted at trial boundary');
    guard.check();
  } }, noControl);
} else {
  process.exitCode = await superviseC(capture, argv, sessionMs, cLimits.session.cleanup, guard, undefined, started);
}
