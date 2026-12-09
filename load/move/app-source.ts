import { command } from '../slice5/stack.ts';

export function verifyAppSource(repo: string, commit: string, selection: { armRef?: string } | undefined, smoke: boolean,
  run = command) {
  const git = (...args: string[]) => run('git', ['-C', repo, ...args]);
  if (!/^[0-9a-f]{40}$/.test(commit) || git('rev-parse', '--verify', commit + '^{commit}') !== commit)
    throw new Error('Commit is unavailable locally');
  const armRef = selection?.armRef;
  // Preserve the uninstrumented functional smoke's local-build path.
  if (!selection && smoke) return undefined;
  const ref = 'refs/remotes/origin/' + (armRef ?? 'main');
  if (armRef !== undefined) git('check-ref-format', ref);
  const tip = git('show-ref', '--verify', '--hash', ref);
  try {
    git('merge-base', '--is-ancestor', commit, tip);
  } catch (error) {
    if ((error as { status?: number }).status !== 1) throw error;
    throw new Error(`App commit ${commit} is not reachable from ${ref}`);
  }
  return armRef === undefined ? undefined : { ref, tip, commit };
}
