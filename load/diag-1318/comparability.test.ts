import assert from 'node:assert/strict';
import test from 'node:test';
import { fingerprintV1 } from '../search-engines/d3r-diag/validity.ts';
import { checkSearchEvidence, type SearchEvidence } from './comparability.ts';

const profile = {messages: 18_000, terms: 18_000 * 276, grams: {'開発': 3600}};
const evidence: SearchEvidence = {
  index: 'CREATE UNIQUE INDEX message_search_terms_lookup ON public.message_search_terms USING btree ' +
    '(organization_id, channel_id, term, created_at DESC, message_id DESC)',
  anchors: Object.fromEntries(Object.entries(fingerprintV1).filter(([id]) => id.includes('224'))),
  tail: profile, stageSTail: profile, app: {messages: 1000, terms: 297_000, grams: {'開発': 200}},
};

test('Search transfer requires the lookup index, every anchor fingerprint and a comparable nonvisible population', () => {
  checkSearchEvidence(evidence);
  assert.throws(() => checkSearchEvidence({...evidence, index: ''}), /lookup index/);
  assert.throws(() => checkSearchEvidence({...evidence, index: evidence.index.replace('created_at DESC', 'created_at')}), /lookup index/);
  assert.throws(() => checkSearchEvidence({...evidence, anchors: {}}), /fingerprint drift/);
  for (const [id, counts] of Object.entries(evidence.anchors)) {
    assert.throws(() => checkSearchEvidence({...evidence, anchors: {...evidence.anchors,
      [id]: {...counts, selection: counts.selection + 1}}}), /fingerprint drift/);
  }
  assert.throws(() => checkSearchEvidence({...evidence, tail: {...profile, terms: 0}}), /unreadable/);
  assert.throws(() => checkSearchEvidence({...evidence, tail: {...profile, messages: 17_990}}), /Send population/);
  assert.throws(() => checkSearchEvidence({...evidence, stageSTail: {...profile, messages: 17_990}}), /Send population/);
  assert.throws(() => checkSearchEvidence({...evidence, app: {...evidence.app, messages: 999}}), /Send population/);
  assert.throws(() => checkSearchEvidence({...evidence, app: {...evidence.app, terms: 260_000}}), /terms per Send/);
  assert.throws(() => checkSearchEvidence({...evidence, app: {...evidence.app, grams: {'開発': 290}}}), /anchor gram drift/);
  assert.throws(() => checkSearchEvidence({...evidence, tail: {...profile, grams: {}}}), /anchor gram drift/);
});
