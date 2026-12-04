import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('the CLI rejects a runs directory inside the checkout before claiming HOST-BUSY', () => {
  const repo = fileURLToPath(new URL('../../../', import.meta.url));
  const runsDir = mkdtempSync(join(repo, 'counts-explain-test-'));
  try {
    writeFileSync(join(runsDir, 'HOST-BUSY'), 'existing claim');
    const entry = fileURLToPath(new URL('counts-explain.ts', import.meta.url));
    const result = spawnSync(process.execPath, [entry, '--smoke', '--image', 'unused', '--runs-dir', runsDir], {
      cwd: import.meta.dirname, encoding: 'utf8', timeout: 10_000,
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /--runs-dir must be outside the checkout/);
  } finally {
    rmSync(runsDir, { recursive: true, force: true });
  }
});
