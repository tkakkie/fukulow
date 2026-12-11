import type { Message, SearchHit } from './api'
import type { createAuthors } from './authors'
import type { MainTimelineLine } from './topic-selectors'

export function watchWorkspaceAuthors(input: {
  topicLines: readonly MainTimelineLine[] | undefined
  timelineMessages: () => readonly Message[] | undefined
  topicId: () => string | null | undefined
  routedTopicMessages: (topicId: string) => readonly Message[] | undefined
  replyMessages: () => readonly Message[] | undefined
  searchMessages: () => readonly Message[] | undefined
  searchLines: () => readonly MainTimelineLine[] | undefined
  isSearchOpen: () => boolean
  searchHits: () => readonly SearchHit[] | undefined
  replyAnchor: () => Message | null
  authors: () => Pick<ReturnType<typeof createAuthors>, 'watch'> | undefined
  selectedId: () => string | undefined
}) {
  const ids: string[] = []
  const collectMessageIds = (message: Message) => {
    ids.push(message.sender)
    for (const mention of message.mentions ?? []) {
      ids.push(mention.member_id)
    }
  }
  for (const line of input.topicLines ?? []) {
    collectMessageIds(line.kind === 'message' ? line.message : line.latestMessage)
  }
  for (const message of input.timelineMessages() ?? []) collectMessageIds(message)
  const topicId = input.topicId()
  if (topicId) {
    for (const message of input.routedTopicMessages(topicId) ?? []) collectMessageIds(message)
  }
  for (const message of input.replyMessages() ?? []) collectMessageIds(message)
  for (const message of input.searchMessages() ?? []) collectMessageIds(message)
  for (const line of input.searchLines() ?? []) if (line.kind === 'topic') collectMessageIds(line.latestMessage)
  if (input.isSearchOpen()) {
    for (const hit of input.searchHits() ?? []) collectMessageIds(hit.message)
  }
  const replyAnchor = input.replyAnchor()
  if (replyAnchor) collectMessageIds(replyAnchor)
  input.authors()?.watch(ids, input.selectedId())
}
