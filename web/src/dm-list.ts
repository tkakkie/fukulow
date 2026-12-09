import type { Dm, DmChanges, DmList } from './api-schema'
import { createDmFence, DmFenceDecision as Decision, type DmPeerBlock, type DmRowEffect, type DmRowsView } from './dm-fence-wasm'

export type { DmRow } from './dm-fence-wasm'

export type DmLane = 'delta' | 'coverage' | 'held' | 'browse' | 'recovery'
type Lane = { cursor?: string; pending: boolean; done: boolean; retryAt: number; attempt: number; stopped: boolean; error: boolean }
export type DmRequest = { id: number; lane: DmLane; cursor?: string; ids?: string[]; recoveryPeer?: string }
export type DmListState = DmRowsView & {
  lanes: Record<DmLane, Lane>; round: string[][]; needsRound: boolean
  budget: number; discoveryUsed: DmLane[]; sharedUsed: DmLane[]; rotation: number
  request?: DmRequest; queued: boolean; paused: boolean; closed: boolean
  recoveryPeer?: string; recovered?: string; recoveryAbsent: boolean; recoveryRenewed: boolean
  status: 'loading' | 'ready' | 'error'; error: boolean
  // One notice-driven delta beyond the run allowance once the run's delta slot is spent (P-D5, #956).
  noticeDelta: 'idle' | 'armed' | 'spent'
}
const lane = (pending = false): Lane => ({ pending, done: false, retryAt: 0, attempt: 0, stopped: false, error: false })
const dmListState = (paused: boolean): DmListState => ({ rows: [], selected: null,
  lanes: { delta: lane(true), coverage: lane(true), held: lane(), browse: lane(), recovery: lane() },
  round: [], needsRound: true, budget: 5, discoveryUsed: [], sharedUsed: [], rotation: 0,
  queued: false, paused, closed: false, recoveryAbsent: false, recoveryRenewed: false, status: 'loading', error: false, noticeDelta: 'idle', sendBlocks: {} })

export type DmInput =
  | { type: 'demand'; boundary: boolean; periodic?: boolean; notice?: boolean; replace: string[] }
  | { type: 'select'; id: string | null }
  | { type: 'browse' }
  | { type: 'recover'; peer: string; renewed?: boolean }
  | { type: 'opened'; id: number; dm: Dm; renewed?: boolean }
  | { type: 'peer_refusal'; id: string; error: DmPeerBlock }
  | { type: 'access'; id: string; revoked: boolean }
  | { type: 'pause' | 'resume' | 'close' | 'history_reset' }
  | { type: 'wake'; now: number }
  | { type: 'result'; request: DmRequest; data: DmChanges | DmList }
  | { type: 'failure'; request: DmRequest; retryAt: number; terminal: boolean; stop?: boolean }
  | { type: 'open_failure'; id: number; stop: boolean }

export type DmEffect = DmRowEffect | { type: 'request'; request: DmRequest } | { type: 'close' }

const shared: DmLane[] = ['held', 'browse', 'recovery']
const discovery: DmLane[] = ['delta', 'coverage']
function freezeRound(s: DmListState) {
  const retained = new Set(s.rows.map(row => row.identity.id))
  while (s.round.length && !s.round[0]!.some(id => retained.has(id))) s.round.shift()
  if (s.round.length || !s.needsRound) return
  const ids = s.rows.map(r => r.identity.id)
  for (let i = 0; i < ids.length; i += 50) s.round.push(ids.slice(i, i + 50))
  s.needsRound = false
  s.lanes.held.pending = s.round.length > 0
}
const noticeDelta = (s: DmListState) => s.noticeDelta === 'armed' && s.lanes.delta.pending && !s.lanes.delta.stopped
function nextLane(s: DmListState, now: number): { lane: DmLane; extra: boolean } | undefined {
  if (s.request || s.paused || s.closed) return
  const eligible = (name: DmLane) => s.lanes[name].pending && !s.lanes[name].stopped && s.lanes[name].retryAt <= now
  if (s.budget) for (const name of discovery) if (!s.discoveryUsed.includes(name) && eligible(name)) return { lane: name, extra: false }
  if (noticeDelta(s) && s.lanes.delta.retryAt <= now) return { lane: 'delta', extra: true }
  if (!s.budget || s.sharedUsed.length >= 3) return
  freezeRound(s)
  const order = [...shared.slice(s.rotation), ...shared.slice(0, s.rotation)]
  const lane = order.find(name => eligible(name) && !s.sharedUsed.includes(name)) ?? order.find(eligible)
  return lane && { lane, extra: false }
}
export function dmNextWake(s: DmListState, now: number): number | undefined {
  if (s.paused || s.closed || s.request) return
  if (!s.budget) return noticeDelta(s) ? Math.max(now, s.lanes.delta.retryAt) : undefined
  const allowed = (name: DmLane) => name === 'delta' || name === 'coverage' ? !s.discoveryUsed.includes(name) : s.sharedUsed.length < 3
  const times = [...discovery, ...shared].filter(name => allowed(name) && s.lanes[name].pending && !s.lanes[name].stopped).map(name => Math.max(now, s.lanes[name].retryAt))
  if (noticeDelta(s)) times.push(Math.max(now, s.lanes.delta.retryAt))
  if (s.needsRound && !s.round.length && s.rows.length && s.sharedUsed.length < 3 && !s.lanes.held.stopped) times.push(Math.max(now, s.lanes.held.retryAt))
  return times.length ? Math.min(...times) : undefined
}

export function createDmList(paused = false) {
  const fence = createDmFence(paused)
  let state = dmListState(paused)
  return {
    get: () => state,
    nextWake: (now: number) => dmNextWake(state, now),
    startOpen: fence.startOpen,
    step(input: DmInput) {
      const result = stepDmList(fence, state, input)
      state = result.state
      return result
    },
  }
}

/** Schedule discovery work using the retained view from the DM core. */
function stepDmList(fence: ReturnType<typeof createDmFence>, state: DmListState, input: DmInput):
  { state: DmListState; effects: DmEffect[]; decision?: Decision } {
  // Copy mutable scheduling state and the peer-block view.
  const s: DmListState = { ...state,
    lanes: { delta: { ...state.lanes.delta }, coverage: { ...state.lanes.coverage }, held: { ...state.lanes.held },
      browse: { ...state.lanes.browse }, recovery: { ...state.lanes.recovery } },
    round: [...state.round], discoveryUsed: [...state.discoveryUsed], sharedUsed: [...state.sharedUsed], sendBlocks: { ...state.sendBlocks } }
  const effects: DmEffect[] = []
  let decision: Decision | undefined
  if (s.closed) return { state, effects, decision: Decision.Ignore }
  const demand = () => {
    for (const l of Object.values(s.lanes)) l.stopped = false
    s.lanes.delta.pending = true; s.lanes.coverage.pending = true; s.needsRound = true
    if (s.request) s.queued = true
  }
  const close = () => {
    s.closed = true
    s.request = undefined
    effects.push({ type: 'close' })
  }
  switch (input.type) {
    case 'history_reset': {
      const reset = fence.reset(s)
      if (reset.decision === Decision.Reset) {
        return { state: { ...dmListState(true), selected: s.selected }, effects: reset.effects }
      }
      break
    }
    case 'demand':
      if (input.boundary) effects.push(...fence.replace(s, input.replace).effects)
      if (input.periodic) {
        s.budget = 5; s.discoveryUsed = []; s.sharedUsed = []; s.rotation = (s.rotation + 1) % 3; s.noticeDelta = 'idle'
      }
      // A notice after this run's delta slot (spent or in flight) may be served once without waiting for O5.
      if (input.notice && s.noticeDelta === 'idle' && s.discoveryUsed.includes('delta')) s.noticeDelta = 'armed'
      demand(); break
    case 'pause':
      if (fence.pause() === Decision.Apply) { s.paused = true; s.request = undefined; s.queued = false }
      break
    case 'resume':
      if (fence.resume() === Decision.Apply) { s.paused = false; demand() }
      break
    case 'close':
      if (fence.close() === Decision.Close) close()
      break
    case 'select':
      fence.select(s, input.id)
      break
    case 'browse':
      s.lanes.browse.stopped = false
      if (!s.lanes.browse.done) s.lanes.browse.pending = true
      break
    case 'recover':
      if (s.recoveryPeer !== input.peer || s.recovered || s.recoveryAbsent) { fence.boundary(); s.lanes.recovery = lane(true) }
      s.recoveryPeer = input.peer; s.recovered = undefined; s.recoveryAbsent = false
      s.recoveryRenewed = input.renewed === true
      s.lanes.recovery.stopped = false
      s.lanes.recovery.pending = true
      break
    case 'opened': {
      const result = fence.opened(s, input.id, input.dm, input.renewed === true)
      decision = result.decision
      if (decision === Decision.Apply) {
        s.needsRound = true
        effects.push(...result.effects)
      }
      break
    }
    case 'peer_refusal':
      fence.refuse(s, input.id, input.error)
      break
    case 'access':
      effects.push(...fence.access(s, input.id, input.revoked).effects)
      demand(); break
    case 'wake': {
      const next = nextLane(s, input.now)
      if (!next) break
      const name = next.lane
      const l = s.lanes[name]
      const id = fence.startList()
      if (id === undefined) break
      const held = name === 'held' ? new Set(s.rows.map(row => row.identity.id)) : undefined
      const request: DmRequest = { id, lane: name,
        ...(l.cursor === undefined ? {} : { cursor: l.cursor }),
        ...(held ? { ids: s.round[0]!.filter(id => held.has(id)) } : {}),
        ...(name === 'recovery' ? { recoveryPeer: s.recoveryPeer } : {}),
      }
      if (next.extra) s.noticeDelta = 'spent'
      else {
        if (name === 'delta' || name === 'coverage') s.discoveryUsed.push(name)
        else s.sharedUsed.push(name)
        s.budget--
      }
      s.request = request; s.queued = false
      effects.push({ type: 'request', request }); break
    }
    case 'failure': {
      decision = fence.failList(input.request.id, input.stop === true)
      if (decision === Decision.Ignore) break
      s.request = undefined
      const l = s.lanes[input.request.lane]
      l.retryAt = input.retryAt; l.attempt++; l.stopped = input.terminal; l.error = true
      s.status = 'error'; s.error = true
      if (decision === Decision.Close) close()
      break
    }
    case 'open_failure':
      decision = fence.failOpen(input.id, input.stop)
      if (decision === Decision.Close) close()
      break
    case 'result': {
      const q = input.request
      const recoveryPeer = q.lane === 'recovery' && q.recoveryPeer === s.recoveryPeer ? s.recoveryPeer : undefined
      const page = fence.page(s, q.id, input.data.dms, q.lane === 'held' ? q.ids ?? [] : [], recoveryPeer, s.recoveryRenewed)
      if (page.decision === Decision.Ignore) break
      s.request = undefined
      if (page.decision === Decision.Stale) { s.queued = true; break }
      const l = s.lanes[q.lane]
      l.attempt = 0; l.retryAt = 0; l.error = page.rejected
      if (page.inserted || page.rejected) s.needsRound = true
      for (const effect of page.effects) {
        if (effect.type === 'recovered') {
          s.recovered = effect.id; l.done = true; l.pending = false
        }
        effects.push(effect)
      }
      if (q.lane === 'held') {
        s.round.shift(); l.pending = s.round.length > 0
      } else {
        if ((q.lane === 'browse' || q.lane === 'recovery') && l.cursor !== q.cursor) break
        l.cursor = input.data.next_cursor ?? undefined
        // A notice that armed the notice delta while this delta was in flight still gets it.
        if ('caught_up' in input.data) { l.done = input.data.caught_up; l.pending = q.lane === 'delta' && s.noticeDelta === 'armed' }
        else { l.done = input.data.next_cursor === null; l.pending = q.lane === 'recovery' && !l.done && !s.recovered }
        if (q.lane === 'recovery' && l.done && !s.recovered) s.recoveryAbsent = true
      }
      s.status = 'ready'
      break
    }
  }
  s.error = Object.values(s.lanes).some(l => l.error)
  if (s.error) s.status = 'error'
  return { state: s, effects, decision }
}
