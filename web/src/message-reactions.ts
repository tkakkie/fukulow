import type { Message } from './api'
import type { ReactionFields } from './protocol-types'

export const sameReactions = (a: ReactionFields, b: ReactionFields) =>
  a.reactions_version === b.reactions_version &&
  a.reactions?.length === b.reactions?.length &&
  (a.reactions ?? []).every((r, i) => r.emoji === b.reactions![i].emoji && r.count === b.reactions![i].count) &&
  a.my_reactions?.length === b.my_reactions?.length &&
  (a.my_reactions ?? []).every((emoji, i) => emoji === b.my_reactions![i])

export function applyReactionFields(message: Message, fields: ReactionFields): Message {
  if (sameReactions(message, fields)) return message
  const { reactions_version, reactions, my_reactions } = fields
  const next = { ...message }
  if (reactions_version === undefined) delete next.reactions_version
  else next.reactions_version = reactions_version
  if (reactions === undefined) delete next.reactions
  else next.reactions = reactions
  if (my_reactions === undefined) delete next.my_reactions
  else next.my_reactions = my_reactions
  return next
}

/** Apply Rust's complete Reaction fields to a retained projection row. */
export function refreshMessageReactions(message: Message, updates: Readonly<Record<string, ReactionFields>>): Message {
  const fields = updates[message.id]
  return !message.deleted && fields ? applyReactionFields(message, fields) : message
}
