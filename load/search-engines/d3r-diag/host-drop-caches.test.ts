import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
