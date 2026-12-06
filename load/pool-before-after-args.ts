import type { Mode } from './pool-before-after-summary.ts';

export const bCommit = '956f91e17138dbdd710cca1e21aa05913773f2c2';
export const usage = `Usage:
  node load/pool-before-after.ts --out /absolute/new/external/directory --a-commit <40-hex SHA> [--rehearsal | --diagnostic]
  node load/pool-before-after.ts --out /absolute/new/external/directory --smoke`;

export function parseArgs(args: readonly string[]): { out: string; mode: Mode; aCommit?: string } {
  let out: string | undefined;
  let aCommit: string | undefined;
  let mode: Mode = 'formal';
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
      case '--rehearsal': {
        const requestedMode = arg === '--smoke' ? 'smoke' : arg === '--diagnostic' ? 'diagnostic' : 'rehearsal';
        if (mode !== 'formal' && mode !== requestedMode) throw new Error(`--${mode} and ${arg} cannot be combined.\n${usage}`);
        mode = requestedMode;
        break;
      }
      default:
        throw new Error(`Unknown argument: ${arg}.\n${usage}`);
    }
  }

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
  return { out, mode, aCommit };
}
