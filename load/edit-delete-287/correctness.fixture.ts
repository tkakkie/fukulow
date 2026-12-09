import type { Accepted } from './traffic.ts';

export const uuid = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`;
export const [org, channel, member, generation] = [1, 2, 3, 4].map(uuid);
export const timestamp = '2026-12-08T03:04:05.123456Z';
export const different = '2026-12-08T03:04:05.123457Z';
export const accepted: Accepted[] = (['send', 'edit', 'delete'] as const).map((operation, i) => {
  const body = operation === 'delete' ? undefined : `body ${operation}`;
  return {operation, key: uuid(10 + i), expected: {operation, body, channel, member, generation},
    message: {id: uuid(20 + i), body, deleted: operation === 'delete', created_seq: [3, 1, 2][i], version: 3 + i,
      history_generation: generation, channel_id: channel, sender: member, client_message_id: uuid(10 + i),
      created_at: timestamp, topic_id: null, reply_to: null, reply_root_id: null,
      ...(operation === 'edit' ? {edited_at: timestamp} : {})}};
});
