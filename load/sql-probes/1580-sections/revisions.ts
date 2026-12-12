import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { repo } from '../1579-channel-list/sources.ts';

const candidateRef = 'origin/codex/1580-channel-mute';
const git = (...args: string[]) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 32 * 1024 * 1024 });
const sha = (...args: string[]) => git(...args).toString('utf8').trim();

export function resolveRevisions() {
  const candidate = sha('rev-parse', '--verify', candidateRef + '^{commit}');
  const base = sha('merge-base', candidate, 'origin/main');
  if (base === candidate) throw new Error('Base and candidate must be different commits');
  return { base, candidate };
}

export function serverDiff({ base, candidate }: ReturnType<typeof resolveRevisions>) {
  return createHash('sha256').update(git('diff', '--no-ext-diff', '--no-textconv', '--binary', '--full-index',
    '--no-renames', '--no-color', '--src-prefix=a/', '--dst-prefix=b/', base, candidate, '--', 'server/')).digest('hex');
}

export function verifyServerDiff(expected: string) {
  if (serverDiff(resolveRevisions()) !== expected) throw new Error('PR 1626 server diff changed; result is void');
}
