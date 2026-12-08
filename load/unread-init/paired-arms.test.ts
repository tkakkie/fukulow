import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { grantsFile, readSources, resolveArm, visibilityFile } from './paired-arms.ts';
import { countSource, projectionSources } from './sql.ts';

const [projection, mentions, members, history] = projectionSources();
const mentionsPath = `server/src/${mentions}`;
const workingSource = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');

function armRepo(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'unread-arm-fixture-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  mkdirSync(repo);
  const git = (...args: string[]) => execFileSync('git', [
    '-c', 'user.name=Arm Fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgSign=false', '-c', 'core.autocrlf=false', ...args,
  ], { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' }).trim();
  git('init', '--quiet');
  const write = (file: string, bytes: string | Buffer) => {
    const path = join(repo, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
  };
  const snapshot = (parent?: string) => {
    git('add', '--all');
    const commit = git('commit-tree', git('write-tree'), '-m', 'arm fixture', ...(parent ? ['-p', parent] : []));
    git('update-ref', 'HEAD', commit);
    return commit;
  };
  return { root, repo, write, snapshot };
}

test('resolveArm uses the chosen commit for migration and grant bytes and hashes', t => {
  const { root, repo, write, snapshot } = armRepo(t);
  const initial = 'server/migrations/0001_initial.sql';
  const added = 'server/migrations/0002_added.sql';
  const eagerFiles = {
    [initial]: 'SELECT 1;\n',
    [grantsFile]: 'GRANT SELECT ON eager TO app;\n',
    ...Object.fromEntries(readSources().map(file => [file, `// ${file}\n`])),
    [mentionsPath]: workingSource(mentionsPath),
  };
  for (const [file, bytes] of Object.entries(eagerFiles)) write(file, bytes);
  const eager = snapshot();
  const candidateFiles = {
    ...eagerFiles, [added]: 'SELECT 2;\n', [grantsFile]: 'GRANT SELECT ON candidate TO app;\n',
  };
  write(added, candidateFiles[added]);
  write(grantsFile, candidateFiles[grantsFile]);
  const candidate = snapshot(eager);

  for (const file of Object.keys(candidateFiles)) write(file, 'working tree override\n');
  write('server/migrations/0003_untracked.sql', 'SELECT 3;\n');
  for (const [commit, expected] of [[eager, eagerFiles], [candidate, candidateFiles]] as const) {
    const revision = commit.slice(0, 12);
    const dest = join(root, commit);
    const pin = resolveArm(repo, revision, dest);
    assert.equal(pin.revision, revision);
    assert.equal(pin.commit, commit);
    assert.deepEqual(Object.keys(pin.files).sort(), Object.keys(expected).sort());
    for (const [file, content] of Object.entries(expected)) {
      const bytes = Buffer.from(content);
      assert.deepEqual(readFileSync(join(dest, file)), bytes, file);
      assert.equal(pin.files[file], createHash('sha256').update(bytes).digest('hex'), file);
    }
  }
  assert.throws(() => readFileSync(join(root, eager, added)), { code: 'ENOENT' });
});

test('resolveArm rejects an invalid revision before materializing files', t => {
  const { root, repo, write, snapshot } = armRepo(t);
  write('server/migrations/0001_initial.sql', 'SELECT 1;\n');
  write(grantsFile, 'GRANT SELECT ON fixture TO app;\n');
  for (const file of readSources()) write(file, file === mentionsPath ? workingSource(file) : '// read source\n');
  snapshot();
  const dest = join(root, 'invalid');
  assert.throws(() => resolveArm(repo, 'missing-arm', dest), /rev-parse --verify.*missing-arm/);
  assert.throws(() => readFileSync(join(dest, grantsFile)), { code: 'ENOENT' });
});

const runner = new URL('./paired-run.ts', import.meta.url);
const database = new URL('./database.ts', import.meta.url);
const blockDatabase = 'data:text/javascript,' + encodeURIComponent(`
  import { Database } from ${JSON.stringify(database.href)};
  Database.prototype.start = () => { throw new Error('unexpected PostgreSQL startup'); };
`);

test('rehearsal and formal runs refuse unregistered arm commits before PostgreSQL startup', t => {
  const { root, repo, write, snapshot } = armRepo(t);
  write('server/migrations/0001_initial.sql', 'SELECT 1;\n');
  write(grantsFile, '-- fixture\n');
  for (const file of readSources()) write(file, file === mentionsPath ? workingSource(file) : '// fixture\n');
  const eager = snapshot();
  write('server/migrations/0002_added.sql', 'SELECT 2;\n');
  const candidate = snapshot(eager);
  for (const mode of ['rehearsal', 'full']) {
    const out = join(root, mode);
    const result = spawnSync(process.execPath, ['--import', blockDatabase, fileURLToPath(runner),
      `--${mode}`, '--eager', eager, '--candidate', candidate, '--out', out], { cwd: repo, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    assert.match(JSON.parse(readFileSync(join(out, 'failure.json'), 'utf8')).error, /require the pre-registered arm commits/);
  }
});

const changes = [
  [`server/src/${countSource}`, 'WITH unread_topics', 'WITH /* drift */ unread_topics', 'counts'],
  [`server/src/${projection}`, 'WITH access', 'WITH /* drift */ access', 'projection'],
  [`server/src/${mentions}`, 'WITH mention_page', 'WITH /* drift */ mention_page', 'projection'],
  [`server/src/${members}`, 'SELECT organization_id,id,name', 'SELECT /* drift */ organization_id,id,name', 'projection'],
  [`server/src/${history}`, 'SELECT history_generation', 'SELECT /* drift */ history_generation', 'projection'],
  [visibilityFile, '', '// visibility drift\n', 'visibility'],
] as const;

for (const [changed, from, to, query] of changes) {
  test(`paired runner rejects ${changed} read drift before PostgreSQL startup`, t => {
    const { root, repo, write, snapshot } = armRepo(t);
    write('server/migrations/0001_initial.sql', 'SELECT 1;\n');
    write(grantsFile, 'GRANT SELECT ON fixture TO app;\n');
    write('deploy/db-roles.sql', '-- shared roles\n');
    write('load/compose.yml', readFileSync(new URL('../compose.yml', import.meta.url)));
    mkdirSync(join(repo, 'load/unread-init'), { recursive: true });
    for (const file of readSources()) write(file, workingSource(file));
    const eager = snapshot();
    const source = readFileSync(join(repo, changed), 'utf8');
    assert.ok(source.includes(from), `${changed} no longer contains ${from}`);
    const updated = source.replace(from, to);
    assert.notEqual(updated, source);
    write(changed, updated);
    const candidate = snapshot(eager);
    const out = join(root, 'out');
    const result = spawnSync(process.execPath, ['--import', blockDatabase, fileURLToPath(runner),
      '--pilot', '--eager', eager, '--candidate', candidate, '--out', out], { cwd: repo, encoding: 'utf8', timeout: 15_000 });
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stderr);
    const failure = JSON.parse(readFileSync(join(out, 'failure.json'), 'utf8')).error;
    const expected = query === 'visibility' ? 'ordinary-Channel visibility changed, review the projection SQL extraction'
      : `read SQL differs between arms: ${query}`;
    assert.equal(failure, `Error: ${expected}`);
  });
}
