import catalog from '../../contract/reactions/emoji.json'
import type { ReactionEmoji as ApiReactionEmoji } from './api'

export type ReactionEmojiItem = Readonly<{ emoji: ApiReactionEmoji; label: string }>

export const reactionEmoji: readonly ReactionEmojiItem[] = catalog.emoji as readonly ReactionEmojiItem[]

const labels = new Map<string, string>(reactionEmoji.map(item => [item.emoji, item.label]))

export function reactionEmojiLabel(emoji: string): string {
  return labels.get(emoji) ?? emoji
}
