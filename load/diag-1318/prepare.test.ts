import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSize } from '../diag-621/w1-fixture/build.ts';
import { restoreList, zones } from './prepare.ts';

test('selective restore admits only the W1 data and generator definitions', () => {
  const entries = [
    'TABLE public repro_channels', 'TABLE public repro_phrases', 'FUNCTION public repro_draw(bigint, integer)',
    'FUNCTION public repro_body(bigint)', 'CONSTRAINT public repro_channels repro_channels_pkey',
    'CONSTRAINT public repro_phrases repro_phrases_pkey',
    ...['accounts', 'organizations', 'users', 'channels', 'channel_members', 'messages', 'channel_log', 'repro_channels', 'repro_phrases']
      .map(table => 'TABLE DATA public ' + table),
  ].map((entry, i) => `${i + 1}; 0 42 ${entry} fukulow`);
  const extra = ['50; 0 1 TABLE DATA public _sqlx_migrations fukulow', '51; 1 1 TABLE DATA public message_search_terms fukulow',
    '52; 1 1 TABLE public channels fukulow', '53; 1 1 TABLE DATA public message_append_counts fukulow'];
  assert.equal(restoreList([...entries, ...extra].join('\n')), entries.join('\n') + '\n');
  assert.throws(() => restoreList(entries.slice(1).join('\n')), /TOC mismatch/);
  assert.throws(() => restoreList([...entries, entries[0]].join('\n')), /TOC mismatch/);
});

test('full term reload freezes the fixed prefix and leaves only the final W1 batch plus ties unvacuumed', () => {
  assert.deepEqual(zones(fixtureSize('full')), {middleFirst: 79_001, tailFirst: 162_001, churnLast: 180_000});
  assert.deepEqual(zones(fixtureSize('small')), {middleFirst: 791, tailFirst: 1621, churnLast: 1800});
});
