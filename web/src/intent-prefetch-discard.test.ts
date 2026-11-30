import { expect, it } from 'vitest'
import { record } from './adapter-test-helpers.svelte'
import { shouldDiscardIntent } from './intent-prefetch-discard'
import type { ChannelState, SyncView } from './protocol-types'

const channel: ChannelState = {
  state: 'ready', watched: true, cursor: 0, mutationSeq: 0, versionEpoch: 0,
  messages: [], versions: {}, retiredVersions: [], advancing: [], pending: [],
  hasOlder: false, historyError: false, fillAttempt: 0,
}
const state: SyncView = {
  selfId: 'me', running: true, connected: true, connection: 1, session: 'signed_in',
  organization: 'available', historyGeneration: 'one', historyEpoch: 0, next: 1,
  reconnectAttempt: 0, channels: { A: channel, B: channel },
}

it.each([
  { running: false }, { connected: false }, { session: 'sign_in_required' }, { organization: 'unavailable' },
  { historyGeneration: 'two' }, { historyEpoch: 1 },
] satisfies Partial<SyncView>[])('discards on sync boundary %j', change => {
  expect(shouldDiscardIntent(state, { ...state, ...change }, undefined, 'A')).toBe(true)
})

it.each([
  { watched: false }, { state: 'unavailable' }, { versionEpoch: 1 }, { mutationSeq: 1 },
] satisfies Partial<ChannelState>[])('discards on target Channel change %j', change => {
  const next = { ...state, channels: { ...state.channels, A: { ...channel, ...change } } }
  expect(shouldDiscardIntent(state, next, undefined, 'A')).toBe(true)
  expect(shouldDiscardIntent(state, next, undefined, 'B')).toBe(false)
})

it('keeps intent through watch and confirmation but discards on a target tombstone', () => {
  const before = { ...state, channels: { B: channel } }
  const next = { ...state, channels: { ...state.channels, A: {
    ...channel, subscription: { id: 1, after: 0, confirmed: true, watermark: 0 },
  } } }
  const message = record(1, 'A')
  expect(shouldDiscardIntent(before, next, new Map([['A', [message]]]), 'A')).toBe(false)
  const records = new Map([['A', [{ ...message, deleted: true }]]])
  expect(shouldDiscardIntent(state, next, records, 'A')).toBe(true)
  expect(shouldDiscardIntent(state, next, records, 'B')).toBe(false)
})
