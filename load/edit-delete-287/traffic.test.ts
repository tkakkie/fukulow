import assert from 'node:assert/strict';
import test from 'node:test';
import { expectedStatus, invalidEditedAt, write, type Write } from './traffic.ts';

const timestamp = '2026-12-08T03:04:05.123456Z';

for (const operation of ['send', 'edit', 'delete'] as const) {
  test(`${operation} checks edited_at on successful responses`, async t => {
    const valid = operation === 'edit' ? {edited_at: timestamp} : {};
    let fields: Record<string, unknown> = valid;
    const intent: Write = {operation, channel: 'channel', member: 'member', generation: 'generation', token: 'test',
      body: operation === 'delete' ? undefined : 'body',
      target: operation === 'send' ? undefined : {id: 'target', version: 1, created_seq: 1}};
    const status = expectedStatus(operation);
    t.mock.method(globalThis, 'fetch', (_url: string, request: RequestInit) => {
      const input = JSON.parse(String(request.body));
      const message = {channel_id: intent.channel, history_generation: intent.generation, sender: intent.member,
        id: intent.target?.id ?? 'sent', created_seq: 1, version: operation === 'send' ? 1 : 2,
        client_message_id: input.client_message_id, deleted: operation === 'delete', body: intent.body, ...fields};
      return Response.json(operation === 'send' ? message :
        {message, operation_id: input.operation_id, outcome_version: 2, outcome_deleted: message.deleted}, {status});
    });
    const request = () => write('http://example.test', 'org', intent, new AbortController().signal);
    const accepted = await request();
    assert.equal(accepted.error, null);
    assert.ok(accepted.accepted);
    assert.equal(accepted.accepted.message.edited_at, valid.edited_at);
    const invalid = operation === 'edit' ?
      [{}, {edited_at: 'yesterday'}, {edited_at: '2026-02-30T03:04:05.123456Z'}, {edited_at: timestamp + '\n'}] :
      [{edited_at: timestamp}];
    for (fields of [...invalid, {edited_at: null}]) {
      assert.deepEqual(await request(), {status, error: invalidEditedAt});
    }
  });
}
