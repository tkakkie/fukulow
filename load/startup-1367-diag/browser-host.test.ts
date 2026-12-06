import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBrowserOutput, refuseBrowserRun } from './browser-host.ts';

test('wrong platform, exclusive claim and existing output are refused before launch', t => {
  const temp = mkdtempSync(join(tmpdir(), 'browser-guard-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const out = join(temp, 'out');
  const marker = join(temp, 'HOST-BUSY');
  assert.throws(() => refuseBrowserRun(out, 'linux', marker), /macOS/);
  writeFileSync(marker, 'different owner');
  assert.throws(() => refuseBrowserRun(out, 'darwin', marker), /already exists/);
  rmSync(marker);
  assert.doesNotThrow(() => refuseBrowserRun(out, 'darwin', marker));
  createBrowserOutput(out);
  assert.throws(() => refuseBrowserRun(out, 'darwin', marker), /output directory already exists/);
  assert.throws(() => createBrowserOutput(out), /EEXIST/);
});
