import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { dropCachesArgv, dropCachesPath } from './host.ts';

test('the cache drop calls the installed script with no arguments, matching the README sudoers entry', () => {
  assert.deepEqual(dropCachesArgv, ['-n', dropCachesPath]);
  for (const arg of dropCachesArgv) assert.doesNotMatch(arg, /\s/, arg);
  const readme = readFileSync(new URL('./README.md', import.meta.url), 'utf8');
  assert.equal(/^MEASUREMENT_USER ALL=\(root\) NOPASSWD: (.+)$/m.exec(readme)?.[1], dropCachesPath);
  assert.match(readme, new RegExp(`drop-caches\\.sh ${dropCachesPath}$`, 'm'));
});

test('the installed script syncs, drops all caches and refuses arguments', () => {
  const script = readFileSync(new URL('./drop-caches.sh', import.meta.url), 'utf8');
  assert.match(script, /^#!\/usr\/bin\/env bash\nset -euo pipefail\n/);
  assert.match(script, /\[\[ \$# -eq 0 \]\] \|\|/);
  assert.match(script, /^sync\necho 3 > \/proc\/sys\/vm\/drop_caches\n$/m);
});

test('the installed script parses and exits 2 with a usage line when given an argument', () => {
  const script = fileURLToPath(new URL('./drop-caches.sh', import.meta.url));
  assert.equal(spawnSync('bash', ['-n', script]).status, 0);
  const refused = spawnSync('bash', [script, 'unexpected'], {encoding: 'utf8'});
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /no arguments/);
});
