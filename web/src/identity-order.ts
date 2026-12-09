import type { Message } from './api'
import { applyReactionFields } from './message-reactions'

// Weak keys keep response ordering metadata within the lifetime of retained payloads.
const orders = new WeakMap<object, number>()
let order = 0
export const identityOrder = (value: object): number => orders.get(value) ?? 0
export function rememberIdentityResponse(value: unknown, current = ++order): void {
  function remember(item: unknown) {
    if (!item || typeof item !== 'object' || orders.has(item)) return
    orders.set(item, current)
    for (const child of Object.values(item)) remember(child)
  }
  remember(value)
}

/** Sequence chooses the Message; response order chooses its name-bearing copy. */
export function latestMessageCopy(held: import('./api').Message, incoming: import('./api').Message): import('./api').Message {
  return incoming.id !== held.id ? (incoming.created_seq > held.created_seq ? incoming : held)
    : mergeMessageState(held, incoming)
}

/** A value-equal canonical copy may still be newer than a cached directory rename. */
export function newerMentionResponse(held: readonly import('./api').Message[], message: import('./api').Message): boolean {
  if (!message.mentions?.length) return false
  const old = messageAt(held, message)
  return old !== undefined && identityOrder(message.mentions) > identityOrder(old.mentions ?? old)
}

function messageAt(messages: readonly Message[], message: Message) {
  let lo = 0, hi = messages.length
  while (lo < hi) {
    const mid = (lo + hi) >>> 1
    if (messages[mid].created_seq < message.created_seq) lo = mid + 1
    else hi = mid
  }
  return messages[lo]?.id === message.id ? messages[lo] : undefined
}

/** Body and Mention selection are independent of the Reaction fields. */
export function mergeMessageState(held: Message | undefined, incoming: Message): Message {
  if (held === incoming) return held
  let body = incoming
  if (held && (incoming.version < held.version || (held.deleted && !incoming.deleted) ||
    (incoming.version === held.version && incoming.deleted === held.deleted))) {
    body = held
    if (incoming.version === held.version && !held.deleted) {
      if (incoming.edited_at && !held.edited_at) body = { ...held, edited_at: incoming.edited_at }
      if (incoming.mentions && identityOrder(incoming.mentions) >= identityOrder(held.mentions ?? held) &&
          held.mentions !== incoming.mentions && (held.mentions?.length || incoming.mentions.length)) {
        body = { ...body, mentions: incoming.mentions }
      }
    }
  }
  if (body.deleted) {
    const tombstone = applyReactionFields(body, {})
    if (!('body' in tombstone) && !('mentions' in tombstone) && !('edited_at' in tombstone)) return tombstone
    const { body: _body, mentions: _mentions, edited_at: _edited, ...sanitized } = tombstone
    return sanitized
  }
  const reactions = !held || (incoming.reactions_version !== undefined &&
    incoming.reactions_version >= (held.reactions_version ?? 0)) ? incoming : held
  return applyReactionFields(body, reactions)
}

export function knownMessageState(channel: Pick<import('./protocol-types').ChannelState, 'versions' | 'messages'> | undefined,
  held: import('./api').Message | undefined, incoming: import('./api').Message): import('./api').Message | undefined {
  const version = channel?.versions[incoming.id]
  const cached = channel && messageAt(channel.messages, incoming)
  if (version && (version[0] > incoming.version || (version[1] && !incoming.deleted))) {
    const covers = (m: Message) => m.id === incoming.id && m.version >= version[0] && (!version[1] || m.deleted)
    const current = cached && covers(cached) ? cached : held && covers(held) ? held : undefined
    return current && (version[1] ? current : mergeMessageState(current, incoming))
  }
  if (cached && (cached.deleted || cached.version > incoming.version ||
    (cached.version === incoming.version && cached.edited_at && !incoming.edited_at))) {
    return mergeMessageState(mergeMessageState(held, cached), incoming)
  }
  return mergeMessageState(held, incoming)
}
