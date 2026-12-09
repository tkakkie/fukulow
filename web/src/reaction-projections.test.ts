import { expect, it } from 'vitest'
import { fixtureUuid } from '../scripts/client-core-ids'
import type { Message, MessagePage, ServerEvent } from './api'
import { deferred, ok, reply, replyClient, root } from './reply-test-helpers'
import { msg, replyPage, topicClient } from './topic-test-helpers'

const watermark = 10
const page = (message: Message): MessagePage => ({
  history_generation: message.history_generation, as_of_seq: watermark, observed_seq: watermark, has_more: false,
  messages: [{ ...message, reactions_version: 0, reactions: [], my_reactions: [] }],
})
const event = (message: Message): Extract<ServerEvent, { kind: 'reaction' }> => ({
  type: 'message', kind: 'reaction', history_generation: message.history_generation,
  channel_id: 'A', seq: 11, message_id: message.id, actor_member_id: fixtureUuid('me'), operation_id: 'reaction-operation',
  emoji: '👍', present: true, reactions_version: 11, deleted: false, reactions: [{ emoji: '👍', count: 1 }],
})
const subscribed = (message: Message, caught_up_seq: number): ServerEvent => ({
  type: 'subscribed', channel_id: 'A', caught_up_seq, history_generation: message.history_generation,
})

function projection(kind: 'Topic' | 'Reply') {
  if (kind === 'Topic') {
    const c = topicClient()
    const message = msg(2, 'T')
    c.topicsApi.listTopicMessages.mockResolvedValueOnce(ok(page(message)))
    return { ...c, message, open: () => c.topics.loadTopic('A', 'T'),
      held: () => c.topics.get('A').topic('T').messages.find(m => m.id === message.id) }
  }
  const c = replyClient()
  const message = reply(2)
  c.listMessages.mockResolvedValueOnce(ok({ ...page(message), messages: [] }))
  c.listReplyChain.mockResolvedValueOnce(ok(replyPage({ ...page(message), root_id: root().id })))
  return { ...c, message, open: () => c.replies.open('A', root()),
    held: () => c.replies.get('A').messages.find(m => m.id === message.id) }
}

it.each([
  ['Topic', 'live'],
  ['Topic', 'replay'],
  ['Reply', 'live'],
  ['Reply', 'replay'],
] as const)('refreshes a Message held only in a %s projection on %s delivery', async (kind, delivery) => {
  const c = projection(kind)
  const update = event(c.message)
  await c.sync.start()
  try {
    c.handlers[0].onReady()
    await c.sync.watch('A')
    await c.open()
    expect(c.held()).toMatchObject({ version: c.message.version, reactions: [] })
    expect(c.sync.get().channels.A.messages.some(m => m.id === c.message.id)).toBe(false)
    if (delivery === 'replay') {
      c.listChannelEvents.mockResolvedValueOnce(ok({
        history_generation: c.message.history_generation, events: [update], has_more: false,
      }))
      c.handlers[0].onEvent(subscribed(c.message, update.seq))
    } else {
      c.handlers[0].onEvent(subscribed(c.message, watermark))
      c.handlers[0].onEvent(update)
    }
    await expect.poll(() => c.sync.get().channels.A.cursor).toBe(update.seq)
    expect(c.held()).toMatchObject({
      version: c.message.version, body: c.message.body, reactions_version: update.reactions_version,
      reactions: update.reactions, my_reactions: ['👍'],
    })
    expect(c.sync.get().channels.A.messages.some(m => m.id === c.message.id)).toBe(false)
  } finally {
    await c.sync.close()
  }
})

it('keeps the live Reaction when an older REST response arrives for a Topic projection', async () => {
  const c = topicClient()
  const message = msg(2, 'T')
  const pending = deferred<ReturnType<typeof ok<MessagePage>>>()
  c.topicsApi.listTopicMessages.mockReturnValueOnce(pending.promise)
  await c.boot()
  try {
    const opening = c.topics.loadTopic('A', 'T')
    await expect.poll(() => c.topicsApi.listTopicMessages.mock.calls.length).toBe(1)
    c.handlers[0].onEvent(event(message))
    await expect.poll(() => c.sync.get().channels.A.cursor).toBe(11)
    pending.resolve(ok(page(message)))
    await opening
    expect(c.topics.get('A').topic('T').messages.find(m => m.id === message.id)).toMatchObject({
      version: message.version, reactions_version: 11, reactions: [{ emoji: '👍', count: 1 }], my_reactions: ['👍'],
    })
  } finally {
    await c.sync.close()
  }
})
