import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { formatHostBusy } from '../launcher/host-busy.ts';
import { cHostGuard } from './c-claim.ts';

test('rehearsal accepts its own launcher claim and refuses another job or session', t => {
  const root = mkdtempSync(join(tmpdir(), '1330c-claim-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'runs'));
  const marker = join(root, 'runs/HOST-BUSY');
  const now = new Date();
  writeFileSync(marker, formatHostBusy('1330c', ['c-rehearsal'], now, 'current-session'));
  const env = { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: 'c-rehearsal', FUKULOW_LAUNCH_SESSION: 'current-session' };
  const guard = cHostGuard([root, root], true, env);
  assert.equal(guard.claim?.job, 'c-rehearsal');
  assert.doesNotThrow(guard.check);
  assert.throws(() => cHostGuard([root], false, {}), /another job/);
  assert.throws(() => cHostGuard([root], true, { ...env, FUKULOW_LAUNCH_JOB: 'other' }), /launcher/);
  assert.throws(() => cHostGuard([root], true, { ...env, FUKULOW_LAUNCH_SESSION: 'prior' }), /launcher/);
  writeFileSync(marker, formatHostBusy('1330c', ['other'], now, 'current-session'));
  assert.throws(guard.check, /ownership changed/);
});

test('unconfirmed cleanup holds the owned marker for launcher review', t => {
  const root = mkdtempSync(join(tmpdir(), '1330c-hold-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'runs'));
  const marker = join(root, 'runs/HOST-BUSY');
  const now = new Date();
  const own = formatHostBusy('1330c', ['c-rehearsal'], now, 'current-session');
  const foreign = formatHostBusy('other', ['c-rehearsal'], now, 'different-session');
  const env = { FUKULOW_HOST_BUSY: marker, FUKULOW_LAUNCH_JOB: 'c-rehearsal', FUKULOW_LAUNCH_SESSION: 'current-session' };
  writeFileSync(marker, own);
  const guard = cHostGuard([root], true, env);
  writeFileSync(marker, foreign);
  guard.holdOnUnconfirmedCleanup();
  assert.equal(readFileSync(marker, 'utf8'), foreign);
  writeFileSync(marker, own);
  guard.holdOnUnconfirmedCleanup();
  assert.match(readFileSync(marker, 'utf8'), /^1330 C cleanup unconfirmed/);
  assert.throws(guard.check, /ownership changed/);
});
