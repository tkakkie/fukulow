import assert from 'node:assert/strict';
import test from 'node:test';
import { org, uuid } from '../search-engines/seed.ts';
import { assertW1Visibility, seedMember, sendChannels } from './fixture.ts';
import { applyReloptions, checkReloptions } from './reloptions.ts';

test('fixture admits only 200 public Send Channels with allocators, history, and a migration ledger', () => {
  const rows = Array.from({length: 200}, (_, i) => ({id: uuid(i + 20_001), visibility: 'public', allocator: 4, lastMessage: 4, lastEvent: 4}));
  const check = (data = rows, ledger = 't') => sendChannels(query => query.includes('json_agg') ? JSON.stringify(data) : ledger, org(1));
  assert.equal(check().length, 200);
  assert.throws(() => check(rows.slice(1)), /200 public/);
  assert.throws(() => check([{...rows[0], visibility: 'private'}, ...rows.slice(1)]), /200 public/);
  assert.throws(() => check([{...rows[0], allocator: 0}, ...rows.slice(1)]), /Channel history/);
  assert.throws(() => check([{...rows[0], lastEvent: 3}, ...rows.slice(1)]), /Channel history/);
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

test('restored W1 must retain both analyzed table geometry and a visibility tail', () => {
  const geometry = {tuples: 500, pages: 20, heapPages: 20, visible: 16, frozen: 10};
  const check = (row: object) => assertW1Visibility(() => JSON.stringify(row));
  assert.deepEqual(check(geometry), geometry);
  assert.throws(() => check({...geometry, tuples: -1, visible: 0}), /restore did not preserve/);
  assert.throws(() => check({...geometry, visible: 20}), /visibility tail/);
});
