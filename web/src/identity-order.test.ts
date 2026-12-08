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

it('fills an equal-version edited timestamp without taking an older body or undoing a tombstone', () => {
  const edited = { ...held, version: 4, body: 'canonical', edited_at: '2026-01-02T00:00:00Z' }
  const missingTime = { ...edited, edited_at: undefined }
  const channel = { messages: [edited], versions: { [held.id]: [4, false, 1] as [number, boolean, number] } }
  expect(knownMessageState(channel, undefined, missingTime)).toEqual(edited)
  expect(mergeMessageState(missingTime, { ...edited, body: 'conflicting' })).toEqual(edited)
  const deleted = { ...edited, version: 5, deleted: true }
  const result = mergeMessageState(mergeMessageState(edited, deleted), { ...edited, version: 6 })
  expect(result).toMatchObject({ version: 5, deleted: true })
  expect(result).not.toHaveProperty('body')
  expect(result).not.toHaveProperty('mentions')
  expect(result).not.toHaveProperty('edited_at')
})
