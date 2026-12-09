// Measure the Bridge's multi-Channel teardown steps.
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import type { components } from '../src/api-schema.d.ts'
import { INACTIVE_CHANNEL_LIMIT, type CoreResult, type Input, type SyncCore } from '../src/protocol-types.ts'
import { FIXTURE_GENERATION, fixtureUuid } from './client-core-ids.ts'
import { summarizeSamples } from './measure-stats.ts'

export const TEARDOWN_INPUTS = ['stop', 'organization_unavailable'] as const satisfies readonly Input['type'][]
export const TEARDOWN_CHANNEL_COUNTS = [1, 8, 16] as const
export const TEARDOWN_WARMUPS = 30
export const TEARDOWN_REPETITIONS = 100
type TeardownInput = typeof TEARDOWN_INPUTS[number]
type Message = components['schemas']['Message']

const channelIds = [11, 3, 14, 6, 1, 9, 16, 5, 12, 2, 15, 7, 4, 13, 8, 10].map(
  id => `00000000-0000-4000-8000-${id.toString(16).padStart(12, '0')}`,
)
const selfId = fixtureUuid('teardown-self')

export function seedTeardownCore(
  createCore: (selfId: string) => SyncCore, channelsCount: number, makeMessage: (seq: number, channel: string) => Message,
) {
  const core = createCore(selfId)
  const connect = core.step({ type: 'session_start', selfId }).effects.find(e => e.type === 'connect')
  assert(connect)
  core.step({ type: 'connection_ready', connection: connect.id })
  const ids = channelIds.slice(0, channelsCount)
  const unwatched = Math.min(INACTIVE_CHANNEL_LIMIT, Math.floor(channelsCount / 2))
  const timers: number[] = []
  for (const [i, channel] of ids.entries()) {
    const history = core.step({ type: 'watch', channel }).effects.find(e => e.type === 'fetch_history')
    assert(history)
    core.step({ type: 'history_result', request: history.id, page: {
      history_generation: FIXTURE_GENERATION, as_of_seq: 2, observed_seq: 2, messages: [makeMessage(1, channel), makeMessage(2, channel)], has_more: false,
    } })
    core.step({ type: 'event', connection: connect.id, event: {
      history_generation: FIXTURE_GENERATION, type: 'subscribed', channel_id: channel, caught_up_seq: 2,
    } })
    const watched = i < channelsCount - unwatched
    if (!watched) core.step({ type: 'unwatch', channel })
    const send = (kind: string) => {
      const effect = core.step({
        type: 'user_send', channel, clientMessageId: fixtureUuid(`${channel}-${kind}`), body: `${kind} in Channel ${i}`,
      }).effects.find(e => e.type === 'send')
      assert(effect)
      return effect.id
    }
    const request = send('throttled')
    const wait = core.step({ type: 'send_failed', request, status: 429 }).effects.find(e => e.type === 'wait')
    assert(wait?.purpose === 'send_retry' && core.timer(wait.id))
    timers.push(wait.id)
    const sending = send('sending')
    const view = core.get().channels[channel]
    assert(core.request(sending)?.type === 'send' && view?.watched === watched && view.messages.length === 2 &&
      view.pending.length === 2 && view.pending[0].state === 'throttled' && view.pending[1].state === 'sending',
    `Unexpected seeded state for Channel ${channel}`)
  }
  assert.equal(Object.keys(core.get().channels).length, channelsCount)
  assert.equal(core.requestCount(), channelsCount)
  return { core, ids, timers }
}

export function assertTeardown(
  { core, ids, timers }: ReturnType<typeof seedTeardownCore>, type: TeardownInput, result: CoreResult,
  before: ReturnType<SyncCore['get']>,
) {
  assert.deepEqual([...result.changedChannels], ids)
  assert(result.stateChanged && result.records.size === 0)
  assert.equal(result.effects.filter(e => e.type === 'close').length, 1)
  assert.deepEqual(result.effects.flatMap(e => e.type === 'cancel_timer' ? [e.id] : []).sort((a, b) => a - b), timers)
  assert(timers.every(id => core.timer(id) === undefined))
  assert.equal(core.requestCount(), 0)
  const after = core.get()
  assert(!after.running && !after.connected && after.connection === null)
  assert.deepEqual(result.sendTransitions, ids.flatMap(channel => before.channels[channel].pending.map(p => ({
    channel_id: channel, client_message_id: p.clientMessageId, admission: 'closed', confirmation: 'unconfirmed',
  }))))
  if (type === 'stop') {
    assert.deepEqual(after.channels, {})
    assert(!core.hasPending())
  } else {
    assert.equal(after.organization, 'unavailable')
    assert.deepEqual(Object.keys(after.channels), ids)
    for (const channel of ids) {
      const view = after.channels[channel]
      assert(view.state === 'unavailable' && view.subscription === undefined)
      assert.equal(view.messages, before.channels[channel].messages)
      assert.deepEqual(view.pending, before.channels[channel].pending.map(p => ({ ...p, state: 'failed', retryWait: undefined })))
    }
  }
}

export async function measureTeardown(
  createCore: Parameters<typeof seedTeardownCore>[0], makeMessage: Parameters<typeof seedTeardownCore>[2],
  releaseCores: () => Promise<void>, emit: (record: Record<string, unknown>) => void,
) {
  for (const type of TEARDOWN_INPUTS) for (const channelsCount of TEARDOWN_CHANNEL_COUNTS) {
    const samples: number[] = []
    const input: Input = { type }
    for (let trial = 0; trial < TEARDOWN_WARMUPS + TEARDOWN_REPETITIONS; trial++) {
      {
        const setup = seedTeardownCore(createCore, channelsCount, makeMessage)
        const before = setup.core.get()
        const start = performance.now()
        const result = setup.core.step(input)
        const elapsedUs = (performance.now() - start) * 1000
        assertTeardown(setup, type, result, before)
        if (trial >= TEARDOWN_WARMUPS) samples.push(elapsedUs)
      }
      await releaseCores()
    }
    emit({ type: 'teardown', subCase: type, channelsCount, warmups: TEARDOWN_WARMUPS,
      repetitions: TEARDOWN_REPETITIONS, unit: 'us', samples, ...summarizeSamples(samples) })
  }
}
