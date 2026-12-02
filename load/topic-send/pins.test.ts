import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { sourceDigests, timingLabel, k6Label, verifyPins, type Pins } from './pins.ts';
import { maintenanceRelations } from '../diag-621/c3-fixture.ts';

const root = resolve(import.meta.dirname, '../..');
const fake: Pins = { commit: '1'.repeat(40), includes758: false, plain: 'sha256:' + 'a'.repeat(64),
  timed: 'sha256:' + 'b'.repeat(64), k6: 'sha256:' + 'c'.repeat(64), ...sourceDigests(root) };
const git = (args: string[]) => args[0] === 'rev-parse' ? fake.commit : '';
const image = (ids: string[], revision = fake.commit) => {
  const id = ids.at(-1);
  const labels = { 'org.opencontainers.image.revision': revision,
    ...(id === fake.timed && { [timingLabel]: fake.patch }), ...(id === fake.k6 && { [k6Label]: fake.k6Patch }) };
  return JSON.stringify([id, labels]);
};

test('pin verification checks clean commit, patch bytes, image identity, and image build metadata', () => {
  assert.equal(Object.keys(verifyPins(fake, root, git, image)).length, 3);
  assert.throws(() => verifyPins(fake, root, () => '2'.repeat(40), image), /pinned commit/);
  assert.throws(() => verifyPins(fake, root, args => git(args) || ' M file', image), /dirty/);
  assert.throws(() => verifyPins({ ...fake, patch: 'a'.repeat(64) }, root, git, image), /digest/);
  assert.throws(() => verifyPins(fake, root, git, args => image(args, '2'.repeat(40))), /build metadata/);
  assert.throws(() => verifyPins(fake, root, git, args => image([...args.slice(0, -1), fake.plain])), /Image/);
});

test('the ten pre-registered maintenance relations stay fixed', () => {
  assert.deepEqual(maintenanceRelations, ['messages', 'channel_log', 'channel_message_sequences', 'message_search_terms',
    'message_append_counts', 'message_count_corrections', 'channel_read_positions', 'topic_read_positions', 'topics', 'message_mentions']);
});
