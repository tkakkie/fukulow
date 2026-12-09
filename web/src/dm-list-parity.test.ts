import { expect, it } from 'vitest'
import type { Dm } from './api-schema'
import { createDmList, type DmEffect, type DmInput, type DmListState, type DmRequest } from './dm-list'
import * as reference from '../../load/dms-list-reference'
import { dm } from './dm-test-helpers'

const requestView = (request?: DmRequest) => request && {
  lane: request.lane, cursor: request.cursor, ids: request.ids, recoveryPeer: request.recoveryPeer,
}

function stateView(state: DmListState | reference.DmListState) {
  return {
    rows: state.rows.map(row => ({ identity: row.identity, baseline: row.baseline })),
    selected: state.selected, lanes: state.lanes, round: state.round, needsRound: state.needsRound,
    budget: state.budget, discoveryUsed: state.discoveryUsed, sharedUsed: state.sharedUsed, rotation: state.rotation,
    request: requestView(state.request), queued: state.queued, paused: state.paused, closed: state.closed,
    recoveryPeer: state.recoveryPeer, recovered: state.recovered,
    recoveryAbsent: state.recoveryAbsent, recoveryRenewed: state.recoveryRenewed,
    status: state.status, error: state.error, noticeDelta: state.noticeDelta, sendBlocks: state.sendBlocks,
  }
}

function effectView(effects: DmEffect[]) {
  return effects.filter(effect => effect.type !== 'close').map(effect => effect.type === 'request'
    ? { type: 'request', request: requestView(effect.request) } : effect)
}

function parity() {
  const list = createDmList()
  let prior = reference.dmListState()
  function step(input: DmInput, old: reference.DmInput) {
    const result = list.step(input)
    const expected = reference.stepDmList(prior, old)
    prior = expected.state
    expect(effectView(result.effects)).toEqual(effectView(expected.effects))
    expect(stateView(result.state)).toEqual(stateView(prior))
    expect(list.nextWake(1000)).toBe(reference.dmNextWake(prior, 1000))
  }
  function feed(input: Exclude<reference.DmInput, { type: 'opened' | 'result' | 'failure' }>) {
    step(input, input)
  }
  function wake() {
    feed({ type: 'wake', now: 1000 })
    return { current: list.get().request!, old: prior.request! }
  }
  function page(request: ReturnType<typeof wake>, dms: Dm[], next_cursor: string | null = null) {
    const data = request.current.lane === 'delta' || request.current.lane === 'coverage'
      ? { dms: dms.map(({ id, kind, peer }) => ({ id, kind, peer })), next_cursor: next_cursor ?? 'next', caught_up: true }
      : { dms, next_cursor, history_generation: '00000000-0000-4000-8000-000000000515' }
    step({ type: 'result', request: request.current, data }, { type: 'result', request: request.old, data })
  }
  function opening() {
    const id = list.startOpen()!
    const generation = prior.generation
    return (dm: Dm, renewed = false) => step({ type: 'opened', id, dm, renewed }, { type: 'opened', generation, dm, renewed })
  }

  return { list, feed, wake, page, opening, step }
}

it('matches the DM reference through boundaries, recovery, renewal, duplicate rows, held omissions and history reset', () => {
  const { list, feed, wake, page, opening, step } = parity()
  const firstA = dm('A')
  page(wake(), [firstA, dm('A', { peer: { ...firstA.peer, active: false } }), dm('B')])
  page(wake(), [])
  const held = wake()
  expect(held.current.ids).toEqual(['A', 'B'])
  opening()(dm('new'))
  page(held, [dm('A'), dm('new', { as_of_seq: 999 })])
  expect(list.get().rows.map(row => row.identity.id)).toEqual(['A', 'new'])
  expect(list.get().rows[1]?.baseline?.as_of_seq).toBe(10)
  opening()(dm('new', { as_of_seq: 11 }))
  const beforeRecovery = opening()
  feed({ type: 'recover', peer: 'peer-new', renewed: true })
  beforeRecovery(dm('fenced-by-recovery'))
  const recovery = wake()
  expect(recovery.current.lane).toBe('recovery')
  page(recovery, [dm('new', { as_of_seq: 12 })])
  expect(list.get().recovered).toBe('new')
  feed({ type: 'peer_refusal', id: 'A', error: 'dm_peer_access_lapsed' })
  const staleOpen = opening()
  feed({ type: 'demand', boundary: true, periodic: true, replace: ['A'] })
  const stalePage = wake()
  feed({ type: 'access', id: 'A', revoked: true })
  staleOpen(dm('A'), true)
  page(stalePage, [dm('A')])
  feed({ type: 'access', id: 'A', revoked: false })
  opening()(dm('A'), true)

  const failed = wake()
  step({ type: 'failure', request: failed.current, retryAt: 2000, terminal: true },
    { type: 'failure', request: failed.old, retryAt: 2000, terminal: true })
  feed({ type: 'pause' })
  feed({ type: 'resume' })
  feed({ type: 'browse' })
  const retired = wake()
  feed({ type: 'history_reset' })
  feed({ type: 'resume' })
  page(retired, [dm('retired')])
  page(wake(), [dm('fresh')])
  feed({ type: 'close' })
})


it('matches the DM reference through selection, eviction, stale peer refusal and slot reuse', () => {
  const { list, feed, wake, page, opening } = parity()
  for (let i = 0; i < 200; i++) opening()(dm(String(i)))
  feed({ type: 'select', id: '0' })
  feed({ type: 'peer_refusal', id: '1', error: 'dm_peer_access_lapsed' })
  const delta = wake()
  opening()(dm('200'))
  const lateRefusal = { type: 'peer_refusal', id: '1', error: 'dm_peer_deactivated' } as const
  feed(lateRefusal)
  page(delta, [dm('201')])
  expect(list.get().rows.some(row => row.identity.id === '0')).toBe(true)
  expect(list.get().rows.some(row => row.identity.id === '1')).toBe(false)
  expect(list.get().sendBlocks).toEqual({})
})
