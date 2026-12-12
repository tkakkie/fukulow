import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { measureArm } from './arm.ts';
import { launchEvidence } from './launch-evidence.ts';
import { workload } from './options.ts';

function armDirectory(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'fk1579-launch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('a gated stack launch failure saves redacted Compose and db tails before teardown', async t => {
  const dir = armDirectory(t);
  const commands: string[][] = [];
  const sessionToken = 'a7'.repeat(32);
  const stderr = [
    'oversized header '.repeat(150),
    'earlier startup context '.repeat(45).trimEnd(),
    'PGPASSWORD=pg-secret',
    '{"password":"json secret","access_token":"api-secret"}',
    'Authorization: Bearer bearer-secret',
    'postgresql://user:url-secret@db/fukulow',
    'Error: db exited',
  ].join('\n');
  let env: NodeJS.ProcessEnv;
  const exec = t.mock.method(childProcess, 'execFileSync', (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    assert.equal(file, 'docker');
    commands.push(args);
    if (args[9] !== 'up') return '';
    env = options.env;
    throw Object.assign(new Error('Command failed: argument-only-secret'), {
      status: 1, stdout: 'stdout-only-secret', stderr: Buffer.from(stderr),
    });
  });
  const spawn = t.mock.method(childProcess, 'spawnSync', (file: string, args: string[], options: { env: NodeJS.ProcessEnv }) => {
    assert.equal(file, 'docker');
    assert.equal(options.env, env);
    commands.push(args);
    return { status: 0, stdout: [
      'oversized header '.repeat(150),
      'db-1 | /docker-entrypoint-initdb.d/10-db-roles.sh: Permission denied',
      `ALTER ROLE role PASSWORD E'role secret'`,
      `LINE 1: SELECT convert_to('${sessionToken}', 'UTF8');`,
      `Generated credentials were ${env.LOAD_APP_PASSWORD}, ${env.LOAD_DB_PASSWORD}, ${env.LOAD_SETUP_TOKEN}`,
    ].join('\n'), stderr: 'debug --token cli-secret' };
  });
  syncBuiltinESMExports();
  t.after(() => {
    exec.mock.restore();
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  let detail = '';
  await assert.rejects(measureArm({
    kind: 'base', source: { sha: 'base', source: dir, tag: 'app', loadSha256: 'digest', serverTree: '', migrationTree: '' },
    image: { id: 'app', revision: 'base' }, pgImage: 'pg', pgId: 'pg', dir, scratch: dir, project: 'test',
    scope: 'NOT EVIDENCE', smoke: false, workload: workload('rehearsal'), signal: new AbortController().signal,
    guard: () => assert.fail('Unexpected guard'), measure: () => assert.fail('Unexpected measurement'),
  }), (error: Error) => {
    detail = error.message;
    return detail.startsWith('stack launch · command failed\nstderr:\n');
  });

  const launch = commands[0].slice(0, 9);
  assert.deepEqual(commands, [
    [...launch, 'up', '-d', '--no-build', '--wait', '--pull', 'never', '--wait-timeout', '90', 'db'],
    [...launch, 'logs', '--no-color', '--tail', '100', 'db'],
    [...launch, 'down', '--volumes', '--remove-orphans'],
  ]);
  const compose = readFileSync(join(dir, 'compose-stderr.log'), 'utf8');
  const db = readFileSync(join(dir, 'db-logs.log'), 'utf8');
  for (const log of [compose, db]) {
    assert.ok(Buffer.byteLength(log) <= 2048);
    assert.doesNotMatch(log, /oversized header/);
  }
  assert.match(compose, /earlier startup context/);
  assert.doesNotMatch(detail, /earlier startup context/);
  for (const text of [compose, detail]) {
    assert.match(text, /PGPASSWORD=\[redacted\]/);
    assert.match(text, /Error: db exited$/);
    assert.doesNotMatch(text, /pg-secret|json secret|api-secret|bearer-secret|url-secret|argument-only-secret|stdout-only-secret/);
  }
  assert.match(db, /Permission denied/);
  assert.match(db, /Generated credentials were \[redacted\], \[redacted\], \[redacted\]/);
  assert.doesNotMatch(db, /role secret|cli-secret|a7a7a7/);
});

test('stack launch evidence truncates overlong UTF-8 lines at byte boundaries', t => {
  const dir = armDirectory(t);
  const detail = launchEvidence(dir, { status: 1, stderr: '失'.repeat(1000) });
  assert.equal(readFileSync(join(dir, 'compose-stderr.log'), 'utf8'), '失'.repeat(682));
  assert.equal(detail, 'command failed\nstderr:\n' + '失'.repeat(170));
  assert.match(readFileSync(join(dir, 'db-logs.log'), 'utf8'), /unavailable/);
});
