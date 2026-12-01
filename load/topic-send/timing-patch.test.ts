import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '../..');

test('Topic-send timing patch applies to HEAD', () => {
  // Check staged sources so the merge can be verified before it is committed.
  execFileSync('git', [
    'apply', '--cached', '--check', '--whitespace=error', resolve(import.meta.dirname, 'timing.patch'),
  ], {cwd: root, encoding: 'utf8'});
});
