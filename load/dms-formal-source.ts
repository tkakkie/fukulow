import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { baselinePaths, baselineSource } from './pool-overhead-baseline.ts';
import { dockerfileBases } from './dms-formal-local.ts';
import { checked, type Executor } from './dms-formal-exec.ts';

export async function checkoutSource(exec: Executor, repository: string, source: string, revision: string, local: boolean, signal?: AbortSignal) {
  const git = (args: string[], timeout: number) => checked(exec, { program: 'git', args, timeout, signal, captureStderr: true });
  await git(['clone', ...(local ? ['--no-hardlinks'] : []), '--no-checkout', repository, source], 600_000);
  await git(['-C', source, 'checkout', '--detach', revision], 120_000);
  if (await git(['-C', source, 'rev-parse', 'HEAD'], 120_000) !== revision) throw new Error('Source SHA mismatch');
}

export async function applyBaselinePatch(exec: Executor, source: string, patch: string, digest: string | undefined, signal?: AbortSignal) {
  const git = (...args: string[]) => checked(exec, { program: 'git', args: ['-C', source, ...args], signal, captureStderr: true });
  if (createHash('sha256').update(readFileSync(patch)).digest('hex') !== digest) throw new Error('Reviewed patch digest mismatch');
  const originals = await Promise.all(baselinePaths.map(path => git('show', 'HEAD:' + path)));
  await git('apply', '--check', patch);
  await git('apply', patch);
  if (await git('diff', '--summary')) throw new Error('Baseline mode/rename change');
  const paths = (await git('diff', '--name-only')).split('\n').sort();
  if (JSON.stringify(paths) !== JSON.stringify([...baselinePaths].sort())) throw new Error('Baseline path allowlist mismatch');
  baselinePaths.forEach((path, index) => {
    if (readFileSync(source + '/' + path, 'utf8').trimEnd() !== baselineSource(path, originals[index]! + '\n').trimEnd()) throw new Error('Baseline hunk mismatch');
  });
}

export function toolchainBases(dockerfile: string) {
  const bases = dockerfileBases(dockerfile);
  return (['rust', 'node'] as const).map(kind => {
    const pin = bases.find(base => base.startsWith(kind + ':'));
    if (!pin || !/@sha256:[a-f0-9]{64}$/.test(pin)) throw new Error('Missing exact build base pin');
    return { kind, pin };
  });
}
