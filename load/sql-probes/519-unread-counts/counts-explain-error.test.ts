import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import test from 'node:test';
import { promisify } from 'node:util';
import { captureErrorDetail } from './counts-explain-error.ts';

const fixture = 'PGPASSWORD=fixture-only';
const args = ['-e', 'process.stderr.write("FATAL: " + process.argv[1]); process.exit(1)', fixture];

test('redacts a real execFile error with a credential in cmd and stderr', async () => {
  await assert.rejects(promisify(execFile)(process.execPath, args), (error: Error & { cmd?: string }) => {
    assert.ok(error.cmd?.includes(fixture));
    assert.equal(captureErrorDetail(error), 'command failed');
    return true;
  });
});

test('redacts a real execFileSync error with a credential in the message and no cmd', () => {
  assert.throws(() => execFileSync(process.execPath, args, { stdio: 'pipe' }), (error: Error) => {
    assert.ok(!('cmd' in error));
    assert.ok(error.message.includes(fixture));
    assert.equal(captureErrorDetail(error), 'command failed');
    return true;
  });
});

test('recognizes each command failure indicator on its own', () => {
  for (const properties of [{ cmd: undefined }, { output: [] }, { status: null }]) {
    assert.equal(captureErrorDetail(Object.assign(new Error(fixture), properties)), 'command failed');
  }
  assert.equal(captureErrorDetail(new Error(`Command failed: ${fixture}`)), 'command failed');
});

test('retains ordinary diagnostics and scrubs any inline password assignments', () => {
  assert.equal(captureErrorDetail(new Error('Runtime role differs')), 'Runtime role differs');
  assert.equal(captureErrorDetail(new Error(`Setup failed with ${fixture}\nPGPASSWORD=second`)),
    'Setup failed with PGPASSWORD=[redacted]\nPGPASSWORD=[redacted]');
});
