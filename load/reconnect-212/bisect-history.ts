import { git } from './backport.ts';

export function firstParentCommits(root: string, fromRef: string, toRef: string): string[] {
  const from = git(root, 'rev-parse', '--verify', `${fromRef}^{commit}`);
  const to = git(root, 'rev-parse', '--verify', `${toRef}^{commit}`);
  if (from === to) throw new Error('bisect requires distinct --from and --to commits');
  const history = git(root, 'rev-list', '--first-parent', to).split('\n');
  const end = history.indexOf(from);
  if (end === -1) throw new Error('--from must be on the first-parent history of --to');
  return history.slice(0, end + 1).reverse();
}
