import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { baselinePaths, baselineSource } from './pool-overhead-baseline.ts';

const root = resolve(import.meta.dirname, '..');

test('baseline applies to HEAD and changes only the exact instrumentation hunks', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pool-baseline-test-'));
  const git = (args: string[], env = process.env) => execFileSync('git', args, {cwd: root, env, encoding: 'utf8'});
  try {
    // A staged merge contains the reviewed sources before a maintainer commits it.
    const base = git(['write-tree']).trim();
    const env = {...process.env, GIT_INDEX_FILE: join(dir, 'index')};
    const staged = (...args: string[]) => git(args, env);
    staged('read-tree', base);
    const patch = join(root, 'load/pool-overhead-baseline.patch');
    staged('apply', '--cached', '--check', patch);
    staged('apply', '--cached', patch);
    assert.equal(staged('diff', '--cached', '--summary', base), '');
    assert.deepEqual(staged('diff', '--cached', '--name-only', base).trim().split('\n').sort(), [...baselinePaths].sort());
    for (const path of baselinePaths) {
      assert.equal(staged('show', ':' + path), baselineSource(path, staged('show', base + ':' + path)));
    }
    assert.throws(() => baselineSource('server/src/database/pool.rs', ''), /allowlist/);
  } finally {
    rmSync(dir, {recursive: true, force: true});
  }
});
