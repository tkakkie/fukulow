import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { tokenizeMessageBody } from './message-format'
import { controllerClient, flush, ready, record } from './sync-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

async function pendingSend(client: ReturnType<typeof controllerClient>) {
  const message = { ...record(101), sender: 'me', client_message_id: 'pending-send' }
  const send = (await client.feed({
    type: 'user_send', channel: 'A', client_message_id: message.client_message_id, body: message.body,
  })).find(effect => effect.type === 'send')!
  const formatPending = () => tokenizeMessageBody(message.body, undefined, true, message.client_message_id)
  return { message, send, formatPending }
}

it.each(['create', 'projection'] as const)('drops only the pending format on %s confirmation', async source => {
  const client = controllerClient()
  try {
    await ready(client)
    const { message, formatPending } = await pendingSend(client)
    const formatConfirmed = () => tokenizeMessageBody(message.body, message.mentions, false, message.id)
    const pending = formatPending()
    const confirmed = formatConfirmed()

    if (source === 'create') await client.feed({ type: 'message', kind: 'create', message, channel: 'A' })
    else await client.sync.settleHistory('A', [message])

    expect(client.sync.get().channels.A.pending).toEqual([])
    expect(formatPending()).not.toBe(pending)
    expect(formatConfirmed()).toBe(confirmed)
  } finally {
    await client.sync.close()
  }
  expect(vi.getTimerCount()).toBe(0)
})

it.each(['ack', 'event'] as const)('evicts the cached pending body when a Reaction %s reports deletion first', async source => {
  const client = controllerClient()
  try {
    await ready(client)
    const { message, send, formatPending } = await pendingSend(client)
    const pending = formatPending()
    await client.feed({ type: 'ack', respond_to: send, channel: 'A', message })
    expect(client.sync.get().channels.A.pending).toEqual([])
    // The confirmed row is offscreen. A last render of the old pending row can still cache its body.
    const recached = formatPending()
    expect(recached).not.toBe(pending)

    const reaction = {
      history_generation: message.history_generation, message_id: message.id, operation_id: 'reaction-op',
      emoji: '👍', present: true, reactions_version: 102, deleted: true,
    } as const
    if (source === 'ack') {
      await client.sync.applyReactionAck('A', {
        ...reaction, member_id: 'me', observed_seq: 103, operation_event_seq: 102, reactions: [], my_reactions: [],
      }, client.sync.historyIssue()!, client.sync.get().channels.A.subscription!.id)
    } else {
      client.sockets.at(-1)!.onEvent({
        ...reaction, type: 'message', kind: 'reaction', seq: 102, channel_id: 'A',
        actor_member_id: '00000000-0000-4000-8000-000000000002',
      })
      await flush()
    }

    expect(client.sync.messageKnownDeleted('A', message.id)).toBe(true)
    expect(client.sync.get().channels.A.messages.find(m => m.id === message.id)?.deleted).toBe(false)
    expect(formatPending()).not.toBe(recached)
  } finally {
    await client.sync.close()
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('clears all formatted bodies when the history generation resets', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    const message = record(100)
    const { formatPending } = await pendingSend(client)
    const formatConfirmed = () => tokenizeMessageBody(message.body, message.mentions, false, message.id)
    const pending = formatPending()
    const confirmed = formatConfirmed()

    expect(client.sync.observeHistoryGeneration(message.history_generation)).toBe(true)
    expect(formatPending()).toBe(pending)
    expect(formatConfirmed()).toBe(confirmed)

    expect(client.sync.observeHistoryGeneration('00000000-0000-4000-8000-000000000516')).toBe(false)
    expect(client.sync.get().channels.A.messages).toEqual([])
    expect(formatPending()).not.toBe(pending)
    expect(formatConfirmed()).not.toBe(confirmed)
  } finally {
    await client.sync.close()
  }
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps unrelated formatted bodies when full Reaction and version maps evict a projection tombstone', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    const message = record(1)
    const tombstone = { ...message, version: 2, deleted: true, body: undefined, mentions: undefined }
    const fill = Array.from({ length: 1500 }, (_, index) => {
      const seq = index + 101
      return { ...record(seq), version: seq + 1500, reactions_version: seq + 3000, reactions: [] }
    })
    const format = () => tokenizeMessageBody(message.body, message.mentions, false, message.id)
    const formatUnrelated = () => tokenizeMessageBody('unrelated', undefined, false, record(100).id)

    await client.sync.settleHistory('A', fill)
    const deleted = format()
    const unrelatedBeforeDelete = formatUnrelated()
    await client.sync.settleHistory('A', [tombstone])
    const surviving = formatUnrelated()
    expect(surviving).not.toBe(unrelatedBeforeDelete)

    await client.sync.settleHistory('A', fill)
    await client.sync.settleHistory('A', [tombstone])
    expect(formatUnrelated()).toBe(surviving)
    expect(format()).not.toBe(deleted)
  } finally {
    await client.sync.close()
  }
  expect(vi.getTimerCount()).toBe(0)
})
