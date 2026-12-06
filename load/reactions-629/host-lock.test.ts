import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claimHost } from './host-lock.ts';

test('calibration claims HOST-BUSY exclusively and owns only its marker', t => {
  const directory = mkdtempSync(join(tmpdir(), 'host-lock-629-'));
  t.after(() => rmSync(directory, { recursive: true }));
  const path = join(directory, 'HOST-BUSY');
  const release = claimHost(path, 'first');
  assert.throws(() => claimHost(path, 'second'), /HOST-BUSY exists/);
  assert.equal(readFileSync(path, 'utf8'), 'first\n');
  release();
  assert.equal(existsSync(path), false);
  const releaseSecond = claimHost(path, 'second');
  writeFileSync(path, 'other\n');
  releaseSecond();
  assert.equal(readFileSync(path, 'utf8'), 'other\n');
});
