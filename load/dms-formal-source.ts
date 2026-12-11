import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './dms-formal-config.ts';
import { baselinePaths, baselineSource } from './pool-overhead-baseline.ts';
import { dockerfileBases } from './dms-formal-local.ts';
import { checked, type Executor } from './dms-formal-exec.ts';

const baselinePatchPath = 'load/pool-overhead-baseline.patch';
const patchDigest = (patch: Buffer) => createHash('sha256').update(patch).digest('hex');
export class BaselinePatchError extends Error {}

export function reviewedPoolPatch(config: Config, repository: string) {
  const git = (args: string[], options: { input?: Buffer; env?: NodeJS.ProcessEnv } = {}) =>
    execFileSync('git', ['-C', repository, ...args], { timeout: 120_000, stdio: 'pipe', ...options });
  const patch = config.formalRehearsal ? git(['show', `${config.sha}:${baselinePatchPath}`])
    : readFileSync(join(repository, baselinePatchPath));
  const sha256 = patchDigest(patch);
  if (sha256 !== config.reviewedPatchSha256) throw new BaselinePatchError('Reviewed patch SHA256 mismatch');
  const separateBaseline = config.target === 'local' && config.baselineSha !== undefined && config.baselineSha !== config.sha;
  if (!config.pilot && !config.seedDiagnostic && !separateBaseline) {
    // Check the selected commit in an isolated index, regardless of the working checkout's contents.
    const directory = mkdtempSync(join(tmpdir(), 'dm-formal-patch-'));
    const env = { ...process.env, GIT_INDEX_FILE: join(directory, 'index') };
    try {
      git(['read-tree', `${config.sha}^{commit}`], { env });
      git(['apply', '--cached', '--check', '-'], { env, input: patch });
    } catch (cause) {
      throw new BaselinePatchError(`Cannot apply reviewed baseline patch to selected source ${config.sha}`, { cause });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
  return { patch, sha256 };
}

export async function checkoutSource(exec: Executor, repository: string, source: string, revision: string, local: boolean, signal?: AbortSignal) {
  const git = (args: string[], timeout: number) => checked(exec, { program: 'git', args, timeout, signal, captureStderr: true });
  await git(['clone', ...(local ? ['--no-hardlinks'] : []), '--no-checkout', repository, source], 600_000);
  await git(['-C', source, 'checkout', '--detach', revision], 120_000);
  if (await git(['-C', source, 'rev-parse', 'HEAD'], 120_000) !== revision) throw new Error('Source SHA mismatch');
}

export async function applyBaselinePatch(exec: Executor, source: string, patch: Buffer, digest: string | undefined, signal?: AbortSignal) {
  const git = (...args: string[]) => checked(exec, { program: 'git', args: ['-C', source, ...args], signal, captureStderr: true });
  if (patchDigest(patch) !== digest) throw new Error('Reviewed patch digest mismatch');
  const originals = await Promise.all(baselinePaths.map(path => git('show', 'HEAD:' + path)));
  await checked(exec, { program: 'git', args: ['-C', source, 'apply', '-'], input: patch, signal, captureStderr: true });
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
