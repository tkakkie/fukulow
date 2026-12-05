import { expect, it } from 'vitest'
import type { Message } from './api'
import { knownMessageState, mergeMessageState } from './identity-order'
import { record } from './protocol-test-helpers'

const held: Message = {
  ...record(1), reactions_version: 3, reactions: [{ emoji: '👍', count: 1 }], my_reactions: [],
}

it('carries a Reaction-only update at the same body and aggregate versions', () => {
  const incoming = { ...held, my_reactions: ['👍'] as Message['my_reactions'] }
  expect(mergeMessageState(held, incoming)).toEqual(incoming)
})

it('carries newer Reaction fields past the known body version floor', () => {
  const edited = { ...held, version: 4, body: 'edited' }
  const incoming = { ...held, reactions_version: 5, reactions: [], my_reactions: [] }
  expect(knownMessageState({ versions: { [held.id]: [4, false, 1] }, messages: [edited] }, edited, incoming))
    .toEqual({ ...incoming, version: 4, body: 'edited' })
})

it('retains the newer Reaction fields when a stale REST snapshot has a newer body', () => {
  const latest = { ...held, reactions_version: 5, reactions: [], my_reactions: [] }
  expect(mergeMessageState(latest, { ...held, version: 4, body: 'edited' }))
    .toEqual({ ...latest, version: 4, body: 'edited' })
})
