import assert from 'node:assert/strict';
import test from 'node:test';
import type { MessageStateEvent } from '../../web/src/api-schema.d.ts';
import { accepted, different, generation, timestamp } from './correctness.fixture.ts';
import { checkReplay, writeCheck } from './correctness.ts';
import { deliveryLatencies } from './impact.ts';
import { invalidEditedAt } from './traffic.ts';

const events: MessageStateEvent[] = accepted.map(({operation, message}) => ({type: 'message',
  kind: operation === 'send' ? 'create' : operation, seq: message.version, message}));
const invalidTimestamps = [[timestamp, null], [different, undefined, null], [timestamp, null]] as const;

test('saved write checks distinguish DB, response and observed frame results', () => {
  for (const [dbStateMatches, responseEditedAtMismatch, editedAtMismatch] of [
    [true, false, false], [false, false, false], [true, true, false], [true, false, true],
  ]) {
    const db = {loggedOnce: true, searchConsistent: true, stateMatches: dbStateMatches};
    const responses = [{error: responseEditedAtMismatch ? invalidEditedAt : null}];
    assert.deepEqual(writeCheck(db, responses, editedAtMismatch), {...db, dbStateMatches,
      responseEditedAtMismatch, editedAtMismatch, stateMatches: dbStateMatches && !responseEditedAtMismatch && !editedAtMismatch});
    assert.equal(db.stateMatches, dbStateMatches);
  }
});

test('replay agrees with the response at each position, including edited_at omission', () => {
  const page = {events, history_generation: generation, has_more: false};
  assert.doesNotThrow(() => checkReplay(page, 2, accepted));
  for (const [i, values] of invalidTimestamps.entries()) {
    for (const edited_at of values) {
      const changed = events.map((event, j) => i === j ?
        {...event, message: {...event.message, edited_at: edited_at as string | undefined}} : event);
      assert.throws(() => checkReplay({...page, events: changed}, 2, accepted), {message: invalidEditedAt});
    }
  }
});

test('replay detects edited_at drift alongside other page errors', () => {
  const [send, edit, del] = events;
  const drifted = {...edit, message: {...edit.message, edited_at: different}};
  const page = {events: [send, drifted, del], history_generation: generation, has_more: false};
  for (const changed of [
    {...page, has_more: true},
    {...page, events: [send, drifted]},
    {...page, events: [{...send, message: {...send.message, body: 'wrong'}}, drifted, del]},
    {...page, events: [{...send, message: {...send.message, history_generation: 'wrong'}}, drifted, del]},
    {...page, events: [send, {...drifted, kind: 'delete' as const}, del]},
  ]) {
    assert.throws(() => checkReplay(changed, 2, accepted), {message: invalidEditedAt});
  }
});

test('live delivery checks edited_at on Send, Edit and Delete while timing only Send', () => {
  const result: Parameters<typeof deliveryLatencies>[1] = {zero: 0,
    accepted: accepted.map(entry => ({entry, slot: {channel: 0, member: 0, atMs: 0, measured: true,
      operation: entry.operation}})),
    requests: [{operation: 'send', scheduledMs: 0, startedMs: 1, completedMs: 2, status: 201, error: null}]};
  const receipts = events.map(({seq, kind, message}) => ({id: message.id, seq, kind, atMs: 3, editedAt: message.edited_at}));
  const verify = (batch: typeof receipts) => deliveryLatencies([{member: 1, channel: 0, receipts: batch}], result);
  assert.deepEqual(verify(receipts), {deliveryMs: [2], watcherError: false, editedAtMismatch: false});
  for (const [i, values] of invalidTimestamps.entries()) {
    for (const editedAt of values) {
      const changed = receipts.map((receipt, j) => i === j ? {...receipt, editedAt: editedAt as string | undefined} : receipt);
      assert.deepEqual(verify(changed), {deliveryMs: [2], watcherError: true, editedAtMismatch: true});
    }
  }
  const [send, edit, del] = receipts;
  for (const wrong of [{...edit, id: send.id}, {...edit, kind: 'create' as const}]) {
    assert.deepEqual(verify([send, {...wrong, editedAt: different}, del]),
      {deliveryMs: [2], watcherError: true, editedAtMismatch: true});
  }
});
