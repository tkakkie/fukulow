import type { Mode } from './pool-before-after-summary.ts';

export const bCommit = '956f91e17138dbdd710cca1e21aa05913773f2c2';
export const diagnosticACommit = 'cac02bdadce60c319e6bd461b7b5a420baa3706f';
export const usage = `Usage:
  node load/pool-before-after.ts --out /absolute/new/external/directory --a-commit <40-hex SHA> [--fixed-limits [--rehearsal] | --rehearsal | --diagnostic]
  node load/pool-before-after.ts --out /absolute/new/external/directory --smoke
  node load/pool-before-after.ts --check
Diagnostic and --check options: [--matrix comparison | --matrix server-stages] [--cpu-sets 'server=LIST;client=LIST;housekeeping=LIST' | --legacy-placement]
Diagnostic only: --stage-hooks (required to run --matrix server-stages)
  --matrix server-stages-a-mixed requires --diagnostic, --stage-hooks and the pinned A commit`;

type DiagnosticOptions = {comparison?: true; serverStages?: true; serverStagesAMixed?: true; stageHooks?: true; cpuSets?: string; legacyPlacement?: true};
type RunArgs = DiagnosticOptions & ({out: string; mode: Mode; aCommit?: string} | {mode:'check'});

export function parseArgs(args: readonly string[]): RunArgs {
  let out: string | undefined;
  let aCommit: string | undefined;
  const modes = new Set<Exclude<Mode,'formal'|'fixed-limits-rehearsal'> | 'check'>();
  const diagnostic: DiagnosticOptions = {};
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    switch (arg) {
      case '--out':
      case '--a-commit': {
        const value = args[++i];
        if (!value || value.startsWith('--')) throw new Error(`${arg} requires a value.\n${usage}`);
        if (arg === '--out') {
          if (out !== undefined) throw new Error(`Duplicate --out.\n${usage}`);
          out = value;
        } else {
          if (aCommit !== undefined) throw new Error(`Duplicate --a-commit.\n${usage}`);
          aCommit = value;
        }
        break;
      }
      case '--smoke':
      case '--diagnostic':
      case '--rehearsal':
      case '--fixed-limits':
      case '--check': {
        modes.add(arg.slice(2) as Exclude<Mode,'formal'|'fixed-limits-rehearsal'> | 'check');
        break;
      }
      case '--matrix': {
        const matrix = args[++i];
        if (diagnostic.comparison || diagnostic.serverStages || diagnostic.serverStagesAMixed) {
          throw new Error('--matrix may be specified once.');
        }
        if (matrix === 'comparison') diagnostic.comparison = true;
        else if (matrix === 'server-stages') diagnostic.serverStages = true;
        else if (matrix === 'server-stages-a-mixed') diagnostic.serverStagesAMixed = true;
        else throw new Error('--matrix accepts comparison, server-stages or server-stages-a-mixed.');
        break;
      }
      case '--stage-hooks':
        if (diagnostic.stageHooks) throw new Error('Duplicate --stage-hooks.');
        diagnostic.stageHooks = true;
        break;
      case '--cpu-sets': {
        const value = args[++i];
        if (diagnostic.cpuSets || !value || value.startsWith('--')) throw new Error('--cpu-sets requires one CPU-set specification.');
        diagnostic.cpuSets = value;
        break;
      }
      case '--legacy-placement':
        if (diagnostic.legacyPlacement) throw new Error('Duplicate --legacy-placement.');
        diagnostic.legacyPlacement = true;
        break;
      default:
        throw new Error(`Unknown argument: ${arg}.\n${usage}`);
    }
  }

  const fixedRehearsal = modes.size===2 && modes.has('fixed-limits') && modes.has('rehearsal');
  if (modes.size>1 && !fixedRehearsal) {
    throw new Error(`${[...modes].map(mode=>`--${mode}`).join(' and ')} cannot be combined.\n${usage}`);
  }
  const mode = fixedRehearsal ? 'fixed-limits-rehearsal' : ([...modes][0] ?? 'formal');
  if (diagnostic.cpuSets && diagnostic.legacyPlacement) throw new Error('--cpu-sets and --legacy-placement cannot be combined.');
  if (diagnostic.serverStagesAMixed && mode !== 'diagnostic') {
    throw new Error('--matrix server-stages-a-mixed requires --diagnostic.');
  }
  if (diagnostic.stageHooks && mode !== 'diagnostic') {
    throw new Error('--stage-hooks requires --diagnostic.');
  }
  if (diagnostic.serverStages && mode !== 'check' && !diagnostic.stageHooks) {
    throw new Error('--matrix server-stages requires explicit --stage-hooks.');
  }
  if (diagnostic.serverStagesAMixed && !diagnostic.stageHooks) {
    throw new Error('--matrix server-stages-a-mixed requires explicit --stage-hooks.');
  }
  if (mode === 'check') {
    if (out || aCommit) throw new Error('--check does not accept --out or --a-commit.');
    return { mode, ...diagnostic };
  }
  if (mode !== 'diagnostic' && Object.keys(diagnostic).length) throw new Error('Placement and matrix options require --diagnostic or --check.');
  if (!out) throw new Error(`--out is required.\n${usage}`);
  if (mode === 'smoke') {
    if (aCommit !== undefined) throw new Error(`--smoke does not accept --a-commit.\n${usage}`);
    return { out, mode };
  }
  if (aCommit === undefined) throw new Error(`--a-commit is required in ${mode} mode.\n${usage}`);
  if (aCommit.length !== 40 || !/^[0-9a-f]+$/.test(aCommit)) {
    throw new Error(`--a-commit requires exactly 40 lowercase hexadecimal characters.\n${usage}`);
  }
  if (aCommit === bCommit) throw new Error('--a-commit must differ from B (956f91e).');
  if (diagnostic.serverStagesAMixed && aCommit !== diagnosticACommit) {
    throw new Error(`--matrix server-stages-a-mixed requires --a-commit ${diagnosticACommit}`);
  }
  return { out, mode, aCommit, ...diagnostic };
}
