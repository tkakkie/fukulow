import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('Topic-send timing patch applies to HEAD', () => {
  const dir = mkdtempSync(resolve(tmpdir(), 'topic-send-timing-test-'));
  const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  let added = false;
  try {
    git(root, ['worktree', 'add', '--detach', dir, 'HEAD']);
    added = true;
    git(dir, ['apply', '--check', '--whitespace=error', resolve(import.meta.dirname, 'timing.patch')]);
  } finally {
    if (added) git(root, ['worktree', 'remove', dir]);
    rmSync(dir, { recursive: true, force: true });
  }
});
