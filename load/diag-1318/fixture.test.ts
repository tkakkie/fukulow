import assert from 'node:assert/strict';
import test from 'node:test';
import { org, uuid } from '../search-engines/seed.ts';
import { seedMember, sendChannels } from './fixture.ts';
import { applyReloptions, checkReloptions } from './reloptions.ts';

test('fixture admits only 200 public Send Channels with allocators, history, and a migration ledger', () => {
  const rows = Array.from({length: 200}, (_, i) => ({id: uuid(i + 20_001), visibility: 'public'}));
  const check = (data = rows, ledger = 't', history = 't') => sendChannels(query => {
    if (query.includes('json_agg')) return JSON.stringify(data);
    if (query.includes('_sqlx_migrations')) return ledger;
    assert.match(query, /UNION ALL SELECT organization_id, channel_id, event_seq/);
    assert.match(query, /count\(DISTINCT seq\)/);
    return history;
  }, org(1));
  assert.equal(check().length, 200);
  assert.throws(() => check(rows.slice(1)), /200 public/);
  assert.throws(() => check([{...rows[0], visibility: 'private'}, ...rows.slice(1)]), /200 public/);
  assert.throws(() => check(rows, 't', 'f'), /Channel history/);
  assert.throws(() => check(rows, 'f'), /migration history/);
  assert.match(seedMember(query => {
    assert.ok(query.includes('INSERT INTO account_sessions'));
    assert.ok(query.includes(org(1)));
    return '';
  }, org(1)), /^[0-9a-f]{64}$/);
});

test('arm reloptions are clone-only and reject inherited autovacuum disablement', () => {
  checkReloptions('D0', []);
  const arm = ['autovacuum_freeze_min_age=0', 'autovacuum_vacuum_insert_threshold=1000000', 'autovacuum_vacuum_insert_scale_factor=0'];
  checkReloptions('D2', arm);
  assert.throws(() => checkReloptions('D0', ['autovacuum_enabled=false']), /autovacuum_enabled=false/);
  assert.throws(() => checkReloptions('D2', arm.slice(1)), /mismatch/);
  const seen: string[] = [];
  applyReloptions(query => {seen.push(query); return '[]';}, 'stage_w_' + '0'.repeat(32), 'D0');
  assert.match(seen[0], /current_database.*RESET \(autovacuum_enabled/s);
  assert.throws(() => applyReloptions(() => assert.fail('must never touch the template'), 'stage_w_template', 'D0'));
});
