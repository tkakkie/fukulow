import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { config } from './config.ts';

const repository = new URL('../../', import.meta.url);
const { base, arms: { B: baseline } } = config.replay;
const gitSource = (commit: string, file: string) =>
  execFileSync('git', ['show', `${commit}:${file}`], { cwd: repository });

test('B instrumentation preserves every preregistered statement source byte for byte', () => {
  // Page builders, authorization fragments, scoping wrappers and purge discovery.
  const unchanged = [
    'server/src/auth.rs',
    'server/src/auth/authorization.rs',
    'server/src/auth/history.rs',
    'server/src/auth/members.rs',
    'server/src/channels.rs',
    'server/src/channels/access.rs',
    'server/src/database.rs',
    'server/src/database/context.rs',
    'server/src/database/generic_plan.rs',
    'server/src/messages.rs',
    'server/src/messages/commit.rs',
    'server/src/messages/history.rs',
    'server/src/messages/log.rs',
    'server/src/messages/mentions.rs',
    'server/migrations/202611140386_dm_discovery_reclamation.sql',
  ];
  for (const file of unchanged) {
    assert.ok(gitSource(baseline, file).equals(gitSource(base, file)), `B statement source differs from base: ${file}`);
  }

  // The scheduler in this file changes to emit visits. The purge operation must stay identical.
  const purge = (commit: string) => {
    const file = 'server/src/messages/receipts.rs';
    const source = gitSource(commit, file);
    const start = source.indexOf('pub(super) async fn purge(');
    const end = source.indexOf('\n}', start);
    assert.ok(start >= 0 && end > start, `Cannot find purge statement source in ${commit}:${file}`);
    return source.subarray(start, end + 2);
  };
  assert.ok(purge(baseline).equals(purge(base)), 'B statement source differs from base: messages::receipts::purge');
});

test('the B fixture names the instrumented pin and retains the original SQL bytes', () => {
  const fixture = readFileSync(new URL('fixtures/statements-b.sql', import.meta.url));
  const sqlStart = fixture.indexOf('\n\n') + 2;
  assert.ok(sqlStart > 1);
  assert.ok(fixture.subarray(0, sqlStart).toString().startsWith(`-- Arm B (${baseline})\n`));
  assert.equal(createHash('sha256').update(fixture.subarray(sqlStart)).digest('hex'),
    'c92f2656aea69a595072846e87e74400bd54de639bad9fa5f219a0c1a3a7e2e9');
});
