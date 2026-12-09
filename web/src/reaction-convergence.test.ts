import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { createCore } from './core-wasm'
import { deferred, ok, reply, replyClient, root } from './reply-test-helpers'
import { msg, replyPage, topicClient } from './topic-test-helpers'
import type { Message, MessagePage, ReplyChainPage, Result } from './api'
import type { Input, ReactionFields, SyncCore } from './protocol-types'

const contract = JSON.parse(readFileSync(new URL('../../contract/realtime/reactions.json', import.meta.url), 'utf8')) as {
  channel: string
  viewer: string
  messages: Record<string, Message>
  events: Record<string, unknown>
  scenarios: {
    name: string
    steps: { input: unknown; cursor: number | null; message?: { id: string }; record?: boolean; fetch?: string; no_fetch?: boolean;
      projection_reactions?: Record<string, ReactionFields> }[]
  }[]
}
const { channel, viewer } = contract

function expand(core: SyncCore, value: unknown): unknown {
  if (Array.isArray(value)) return value.map(value => expand(core, value))
  if (value && typeof value === 'object') {
    const fields = Object.entries(value)
    if (fields.length === 1 && 'message' in value) return contract.messages[String(value.message)]
    if (fields.length === 1 && 'event' in value) return expand(core, contract.events[String(value.event)])
    return Object.fromEntries(fields.map(([key, value]) => [key, expand(core, value)]))
  }
  switch (value) {
    case 'connection': return core.get().connection
    case 'issue': return core.historyIssue()
    case 'subscription': return core.get().channels[channel].subscription?.id
    case 'latest': case 'older': case 'fill': return core.get().channels[channel][value]
    default: return value
  }
}

it('converges across shared live and replay Reaction fixtures', () => {
  for (const scenario of contract.scenarios) {
    const core = createCore(viewer)
    core.step({ type: 'session_start', selfId: viewer })
    core.step({ type: 'connection_ready', connection: core.get().connection! })
    core.step({ type: 'watch', channel })
    for (const [index, expected] of scenario.steps.entries()) {
      const context = `${scenario.name}, step ${index + 1}`
      const input = expand(core, expected.input) as Input
      const previous = core.get().channels[channel]
      const result = core.step(input)
      const view = core.get().channels[channel]
      expect(view.cursor, context).toBe(expected.cursor)
      if (expected.projection_reactions) {
        expect(view.messages, context).toEqual([])
        expect(result.records.size, context).toBe(0)
        expect(result.reactionUpdates?.[channel], context).toEqual(expected.projection_reactions)
      }
      if ((input.type === 'event' && 'kind' in input.event && input.event.kind === 'reaction') || input.type === 'reaction_ack') {
        expect(view.mutationSeq, context).toBe(previous.mutationSeq)
      }
      if (expected.fetch) expect(result.effects, context).toContainEqual(expect.objectContaining({ type: 'fetch_history', page: expected.fetch }))
      if (expected.no_fetch) expect(result.effects, context).not.toContainEqual(expect.objectContaining({ type: 'fetch_history' }))
      if (!expected.message) continue
      const message = view.messages.find(m => m.id === expected.message!.id)!
      const version = message.reactions_version ?? 0
      expect({
        id: message.id, deleted: message.deleted, reactions_version: version,
        reactions: version === 0 ? message.reactions ?? [] : message.reactions, my_reactions: message.my_reactions ?? null,
      }, context).toEqual(expected.message)
      if (message.deleted) {
        expect(message, context).not.toHaveProperty('body')
        expect(message, context).not.toHaveProperty('reactions')
        expect(message, context).not.toHaveProperty('reactions_version')
      } else {
        expect(message.body, context).toBe('m1')
      }
      if (expected.record) {
        expect(result.records.get(channel)?.find(m => m.id === message.id), context).toBe(message)
      } else if (result.records.size === 0 && previous.messages.some(m => m.id === message.id)) {
        expect(message, context).toBe(previous.messages.find(m => m.id === message.id))
      }
    }
  }
})

it.each([false, true])('refetches a Reply chain whose REST observation predates the bootstrap coverage (arrived early: %s)', async arrivedEarly => {
  const c = replyClient()
  const message = root()
  const history = deferred<Result<MessagePage>>()
  c.listMessages.mockReturnValueOnce(history.promise)
  await c.sync.start()
  c.handlers[0].onReady()
  const watching = c.sync.watch('A')
  const first = deferred<Result<ReplyChainPage>>()
  const current = deferred<Result<ReplyChainPage>>()
  c.listReplyChain.mockReturnValueOnce(first.promise).mockReturnValueOnce(current.promise)
  const opening = c.replies.open('A', message)
  await expect.poll(() => c.listReplyChain.mock.calls.length).toBe(1)
  const baseline = ok({
    history_generation: message.history_generation, as_of_seq: 4, observed_seq: 4,
    messages: [message], has_more: false,
  })
  const page = (observed_seq: number, emoji: NonNullable<Message['my_reactions']>[number]) => replyPage({
    history_generation: message.history_generation, as_of_seq: observed_seq, observed_seq,
    root_id: message.id, messages: [{ ...message, reactions_version: 2, reactions: [{ emoji, count: 1 }], my_reactions: [emoji] }],
    has_more: false,
  })
  if (arrivedEarly) {
    first.resolve(ok(page(2, '👍')))
    await first.promise
    expect(c.sync.get().channels.A.cursor).toBeNull()
  }
  history.resolve(baseline)
  await watching
  if (!arrivedEarly) first.resolve(ok(page(2, '👍')))
  await expect.poll(() => c.listReplyChain.mock.calls.length).toBe(2)
  expect(c.sync.get().channels.A.messages[0].my_reactions).toBeUndefined()
  current.resolve(ok(page(4, '😮')))
  await opening
  expect(c.sync.get().channels.A.messages[0].my_reactions).toEqual(['😮'])
  expect(c.sync.get().channels.A.cursor).toBe(4)
  await c.sync.close()
})

function staleReactionPage(message: Message, observed_seq: number, emoji: NonNullable<Message['my_reactions']>[number]): MessagePage {
  return {
    history_generation: message.history_generation, as_of_seq: observed_seq, observed_seq, has_more: false,
    messages: [{ ...message, reactions_version: observed_seq, reactions: [{ emoji, count: 1 }], my_reactions: [emoji] }],
  }
}

it('retries a stale Topic baseline once and drops unverified own Reactions', async () => {
  const c = topicClient()
  const message = msg(1, 'T')
  const list = c.topicsApi.listTopicMessages
  list.mockResolvedValueOnce(ok(staleReactionPage(message, 2, '👍')))
    .mockResolvedValueOnce(ok(staleReactionPage(message, 3, '😮')))
  await c.boot()
  try {
    await c.topics.loadTopic('A', 'T')
    expect(list).toHaveBeenCalledTimes(2)
    const held = c.topics.get('A').topic('T').messages.find(m => m.id === message.id)
    expect(held).toMatchObject({ reactions_version: 3, reactions: [{ emoji: '😮', count: 1 }] })
    expect(held).not.toHaveProperty('my_reactions')
  } finally {
    await c.sync.close()
  }
})

it('retries a stale Reply chain baseline once and drops unverified own Reactions', async () => {
  const c = replyClient()
  const anchor = root()
  const message = reply(2)
  c.listMessages.mockResolvedValueOnce(ok({
    history_generation: anchor.history_generation, as_of_seq: 4, observed_seq: 4, messages: [anchor], has_more: false,
  }))
  const page = (observedSeq: number, emoji: NonNullable<Message['my_reactions']>[number]) =>
    replyPage({ ...staleReactionPage(message, observedSeq, emoji), root_id: anchor.id })
  c.listReplyChain.mockResolvedValueOnce(ok(page(2, '👍'))).mockResolvedValueOnce(ok(page(3, '😮')))
  await c.sync.start()
  try {
    c.handlers[0].onReady()
    await c.sync.watch('A')
    await c.replies.open('A', anchor)
    expect(c.listReplyChain).toHaveBeenCalledTimes(2)
    const held = c.replies.get('A').messages.find(m => m.id === message.id)
    expect(held).toMatchObject({ reactions_version: 3, reactions: [{ emoji: '😮', count: 1 }] })
    expect(held).not.toHaveProperty('my_reactions')
  } finally {
    await c.sync.close()
  }
})
