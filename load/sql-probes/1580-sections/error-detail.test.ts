import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { test } from 'node:test';
import { captureErrorDetail } from '../519-unread-counts/counts-explain-error.ts';
import { armErrorDetail } from './error-detail.ts';

test('sections arm diagnostics redact secrets in child stderr and discard the command and stdout', () => {
  const token = 'a7'.repeat(32);
  const stderr = [
    'PGPASSWORD=database-secret',
    'LOAD_SETUP_TOKEN="setup secret"',
    'Authorization: Bearer bearer-secret',
    `{"password": "json secret", "access_token": "api-secret"}`,
    "ALTER ROLE role PASSWORD 'role secret'",
    'docker --password cli-secret',
    'postgresql://user:url-secret@db/fukulow',
    `LINE 1: SELECT convert_to('${token}', 'UTF8');`,
    'ERROR: foreign key violation',
  ].join('\n');
  assert.throws(() => execFileSync(process.execPath, ['-e', `
    process.stdout.write('stdout-only-secret');
    process.stderr.write(process.argv[1]);
    process.exit(3);
  `, stderr, 'argument-only-secret'], { stdio: 'pipe' }), error => {
    assert.equal(armErrorDetail(error), [
      'command failed', 'stderr:',
      'PGPASSWORD=[redacted]',
      'LOAD_SETUP_TOKEN=[redacted]',
      'Authorization: Bearer [redacted]',
      '{"password": [redacted], "access_token": [redacted]}',
      'ALTER ROLE role PASSWORD [redacted]',
      'docker --password [redacted]',
      'postgresql://[redacted]@db/fukulow',
      "LINE 1: SELECT convert_to('[redacted]', 'UTF8');",
      'ERROR: foreign key violation',
    ].join('\n'));
    assert.equal(captureErrorDetail(error), 'command failed');
    return true;
  });
});

test('sections arm diagnostics keep the last complete stderr lines within 2048 bytes', () => {
  const tail = 'ERROR: insert failed\nDETAIL: duplicate key';
  const error = { status: 3, stderr: 'old line\n' + 'x'.repeat(2500) + '\n' + tail + '\n' };
  const prefix = 'command failed\nstderr:\n';
  assert.equal(armErrorDetail(error), prefix + tail);

  const lastLine = '失'.repeat(1000);
  const truncated = armErrorDetail({ status: 3, stderr: lastLine + '\n' }).slice(prefix.length);
  assert.equal(truncated, '失'.repeat(682));
  assert.ok(Buffer.byteLength(truncated) <= 2048);
  assert.equal(armErrorDetail({ status: 3, stderr: '' }), 'command failed');
  assert.equal(armErrorDetail(new Error('Invalid fixture')), 'Invalid fixture');
});
