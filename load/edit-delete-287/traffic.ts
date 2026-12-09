import { randomUUID } from 'node:crypto';
import type { DeleteMessageRequest, EditMessageRequest, Message, MessageMutationResponse, SendMessageRequest } from '../../web/src/api-schema.d.ts';
import type { Operation, Slot } from './plan.ts';
import { waitUntil } from './wait-until.ts';

export type RequestSample = {
  operation: Operation; scheduledMs: number; startedMs: number | null; completedMs: number | null;
  status: number | null; error: string | null;
};

export type Write = {
  operation: Operation; channel: string; member: string; token: string; generation: string; body?: string;
  target?: Pick<Message, 'id' | 'version' | 'created_seq'>;
};
export type Accepted = {operation: Operation; key: string; message: Message; expected: Omit<Write, 'token'>};

export const expectedStatus = (operation: Operation) => operation === 'send' ? 201 : 200;
export const channelPath = (organization: string, channel: string) => `/api/v1/orgs/${organization}/channels/${channel}`;
export const invalidEditedAt = 'InvalidEditedAt';

export function hasInvalidEditedAt(samples: readonly Pick<RequestSample, 'error'>[] | undefined) {
  return Array.isArray(samples) && samples.some(sample => sample?.error === invalidEditedAt);
}

function validEditedAt(operation: Operation, value: unknown) {
  if (operation !== 'edit') return value === undefined;
  if (typeof value !== 'string' || value.length !== 27 ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) return false;
  // Validate the calendar date without using JavaScript's millisecond precision for equality.
  const milliseconds = value.slice(0, 23) + 'Z';
  const date = new Date(milliseconds);
  return Number.isFinite(date.getTime()) && date.toISOString() === milliseconds;
}

export async function write(base: string, organization: string, w: Write, signal: AbortSignal) {
  const key = randomUUID();
  const {operation, generation, target, body, token, ...scope} = w;
  const path = `${channelPath(organization, w.channel)}/messages`;
  let status: number | null = null;
  try {
    let url = path;
    let input: SendMessageRequest | EditMessageRequest | DeleteMessageRequest;
    if (operation === 'send') {
      if (body === undefined) throw new Error('Missing Send body');
      input = {client_message_id: key, history_generation: generation, body};
    } else {
      if (!target || operation === 'edit' && body === undefined) throw new Error('Missing mutation intent');
      url += `/${target.id}/${operation}`;
      input = {operation_id: key, expected_version: target.version, history_generation: generation,
        ...(operation === 'edit' ? {body: body!} : {})};
    }
    const res = await fetch(base + url, {method: 'POST', redirect: 'error', body: JSON.stringify(input),
      headers: {Authorization: `Bearer ${token}`, 'Content-Type': 'application/json'},
      signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)])});
    status = res.status;
    const text = await res.text();
    if (status !== expectedStatus(operation)) return {status, error: null};
    const value = JSON.parse(text) as Message | MessageMutationResponse;
    const message = 'message' in value ? value.message : value;
    if (!validEditedAt(operation, message.edited_at)) return {status, error: invalidEditedAt};
    if (message.channel_id !== w.channel || message.history_generation !== generation || message.sender !== w.member ||
        message.deleted !== (operation === 'delete') || message.body !== body ||
        !Number.isSafeInteger(message.created_seq) || !Number.isSafeInteger(message.version) ||
        (operation === 'send' ? 'message' in value || message.client_message_id !== key || message.version !== message.created_seq :
          !('message' in value) || value.operation_id !== key || value.outcome_version !== message.version ||
          value.outcome_deleted !== message.deleted || message.id !== target?.id || message.created_seq !== target.created_seq ||
          message.version <= target.version)) throw new Error('Invalid acknowledgement');
    const accepted: Accepted = {operation, key, message, expected: {...scope, operation, generation, target, body}};
    return {status, error: null, accepted};
  } catch (error) {
    return {status, error: error instanceof Error ? error.name : 'Error'};
  }
}

export async function openLoop(slots: readonly Slot[], rates: Partial<Record<Operation, number>>, signal: AbortSignal,
  request: (slot: Slot, index: number) => ReturnType<typeof write>,
  save: (sample: RequestSample, accepted?: Accepted) => void, zero = performance.now() + 100) {
  const pending: Promise<void>[] = [];
  try {
    for (const [index, slot] of slots.entries()) {
      const {operation, atMs: scheduledMs} = slot;
      const startedMs = await waitUntil(scheduledMs, signal, zero);
      const rate = rates[operation];
      if (!rate || rate < 0 || !Number.isFinite(rate)) throw new Error('Invalid arrival rate');
      if (startedMs >= scheduledMs + 1000 / rate) {
        save({operation, scheduledMs, startedMs: null, completedMs: null, status: null, error: null});
      } else {
        pending.push(request(slot, index).then(({status, error, accepted}) => save({operation, scheduledMs, startedMs,
          completedMs: performance.now() - zero, status, error}, accepted)));
      }
    }
  } finally {
    const outcomes = await Promise.allSettled(pending);
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
  }
  return zero;
}
