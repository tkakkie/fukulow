import type { Message } from './api'
import type { Input, SyncView } from './protocol-types'

export type EncodedMessage = Omit<Message, 'body'> & { body?: number }

/** Only confirmed Messages carry references. Pending send text is needed by Rust for retries. */
export function referenceMessageBodies(input: Input, first: number, bodies: string[]): Input {
  const reference = (message: Message): Message => {
    if (typeof message.body !== 'string') return message
    const body = String(first + bodies.length)
    bodies.push(message.body)
    return { ...message, body }
  }
  switch (input.type) {
    case 'ack':
      return { ...input, message: reference(input.message) }
    case 'event':
    case 'socket_frame':
      return input.event.type === 'message' && 'message' in input.event
        ? { ...input, event: { ...input.event, message: reference(input.event.message) } }
        : input
    case 'history_result':
      return { ...input, page: { ...input.page, messages: input.page.messages.map(reference) } }
    case 'events_result':
      return { ...input, page: { ...input.page, events: input.page.events.map(event =>
        event.type === 'message' && 'message' in event ? { ...event, message: reference(event.message) } : event) } }
    case 'settle_history':
      return { ...input, messages: input.messages.map(reference) }
    default:
      return input
  }
}

export function restoreMessageBody(encoded: EncodedMessage, references: string[], first: number,
  incoming: string[], previous: SyncView): Message {
  const message = encoded as unknown as Message
  if (encoded.body === undefined) return message
  const raw = references[encoded.body]
  if (raw === undefined || !/^\d+$/.test(raw)) throw new Error('Missing confirmed Message body')
  const reference = Number(raw)
  // Rust can carry a body forward only from the retained Message at the same identity and version.
  // Look it up in the pre-step view, which still has its body even if this step removes the row.
  const body = reference < first ? retainedBody(previous, encoded) : incoming[reference - first]
  if (body === undefined) throw new Error('Missing confirmed Message body')
  message.body = body
  return message
}

function retainedBody(view: SyncView, message: EncodedMessage): string | undefined {
  const messages = view.channels[message.channel_id]?.messages
  if (!messages) return
  let lo = 0, hi = messages.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (messages[mid].created_seq < message.created_seq) lo = mid + 1
    else hi = mid
  }
  const held = messages[lo]
  if (held?.created_seq === message.created_seq && held.id === message.id && held.version === message.version) return held.body
}
