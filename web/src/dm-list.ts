import type { Dm, DmChanges, DmDiscovery, DmList } from './api-schema'
import { createDmFence, DmFenceDecision as Decision } from './dm-fence-wasm'

export type DmLane = 'delta' | 'coverage' | 'held' | 'browse' | 'recovery'
export type DmRow = { identity: DmDiscovery; baseline?: Dm; access: number; used: number }
type Lane = { cursor?: string; pending: boolean; done: boolean; retryAt: number; attempt: number; stopped: boolean; error: boolean }
export type DmRequest = { id: number; lane: DmLane; cursor?: string; ids?: string[]; recoveryPeer?: string }
export type DmListState = {
  rows: DmRow[]; selected: string | null; clock: number
  lanes: Record<DmLane, Lane>; round: string[][]; needsRound: boolean
  budget: number; discoveryUsed: DmLane[]; sharedUsed: DmLane[]; rotation: number
  request?: DmRequest; queued: boolean; paused: boolean; closed: boolean
  recoveryPeer?: string; recovered?: string; recoveryAbsent: boolean; recoveryRenewed: boolean
  status: 'loading' | 'ready' | 'error'; error: boolean
  // One notice-driven delta beyond the run allowance once the run's delta slot is spent (P-D5, #956).
  noticeDelta: 'idle' | 'armed' | 'spent'
  sendBlocks: Record<string, 'dm_peer_deactivated' | 'dm_peer_access_lapsed'>
}
const lane = (pending = false): Lane => ({ pending, done: false, retryAt: 0, attempt: 0, stopped: false, error: false })
const dmListState = (paused: boolean): DmListState => ({ rows: [], selected: null, clock: 0,
  lanes: { delta: lane(true), coverage: lane(true), held: lane(), browse: lane(), recovery: lane() },
  round: [], needsRound: true, budget: 5, discoveryUsed: [], sharedUsed: [], rotation: 0,
  queued: false, paused, closed: false, recoveryAbsent: false, recoveryRenewed: false, status: 'loading', error: false, noticeDelta: 'idle', sendBlocks: {} })

export type DmInput =
  | { type: 'demand'; boundary: boolean; periodic?: boolean; notice?: boolean; replace: string[] }
  | { type: 'select'; id: string | null }
  | { type: 'browse' }
  | { type: 'recover'; peer: string; renewed?: boolean }
  | { type: 'opened'; id: number; dm: Dm; renewed?: boolean }
  | { type: 'peer_refusal'; id: string; error: 'dm_peer_deactivated' | 'dm_peer_access_lapsed' }
  | { type: 'access'; id: string; revoked: boolean }
  | { type: 'pause' | 'resume' | 'close' | 'history_reset' }
  | { type: 'wake'; now: number }
  | { type: 'result'; request: DmRequest; data: DmChanges | DmList }
  | { type: 'failure'; request: DmRequest; retryAt: number; terminal: boolean; stop?: boolean }
  | { type: 'open_failure'; id: number; stop: boolean }

export type DmEffect = { type: 'request'; request: DmRequest } | { type: 'baseline'; dm: Dm; replace: boolean } |
  { type: 'drop'; id: string } | { type: 'processed'; identity: DmDiscovery } | { type: 'recovered'; id: string } | { type: 'close' }

/** One indivisible P8 tuple; a contradictory equal-position snapshot never supplies partial fields. */
export function chooseDmBaseline(old: Dm | undefined, next: Dm): Dm | undefined {
  if (!old || next.as_of_seq > old.as_of_seq || (next.as_of_seq === old.as_of_seq && next.read_seq > old.read_seq)) return next
  if (next.as_of_seq === old.as_of_seq && next.read_seq === old.read_seq &&
    next.unread_count <= old.unread_count && next.main_unread_count <= old.main_unread_count && next.mention_unread_count <= old.mention_unread_count) return next
  return old
}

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

/** Bounded rows and scheduling. Admission and invalidation come from the DM fence. */
function stepDmList(fence: ReturnType<typeof createDmFence>, state: DmListState, input: DmInput):
  { state: DmListState; effects: DmEffect[]; decision?: Decision } {
  // Copy mutable containers; identities, baselines, requests and frozen id batches are immutable.
  const s: DmListState = { ...state, rows: state.rows.map(row => ({ ...row })),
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
  const remove = (id: string) => {
    s.rows = s.rows.filter(r => r.identity.id !== id)
    delete s.sendBlocks[id]
    effects.push({ type: 'drop', id })
  }
  const replace = (row: DmRow, access: number) => {
    row.access = access
    row.baseline = undefined
    effects.push({ type: 'drop', id: row.identity.id })
  }
  const close = () => {
    s.closed = true
    s.request = undefined
    effects.push({ type: 'close' })
  }
  switch (input.type) {
    case 'history_reset':
      if (fence.reset() === Decision.Reset) {
        return { state: { ...dmListState(true), selected: s.selected },
          effects: s.rows.map(row => ({ type: 'drop', id: row.identity.id })) }
      }
      break
    case 'demand':
      if (input.boundary) {
        const rows = s.rows.filter(row => input.replace.includes(row.identity.id))
        const tokens = fence.replace(rows.length)
        rows.forEach((row, index) => replace(row, tokens[index]))
      }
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
      s.selected = input.id
      for (const row of s.rows) if (row.identity.id === input.id) row.used = ++s.clock
      break
    case 'browse':
      s.lanes.browse.stopped = false
      if (!s.lanes.browse.done) s.lanes.browse.pending = true
      break
    case 'recover':
      if (s.recoveryPeer !== input.peer || s.recovered || s.recoveryAbsent) { fence.replace(0); s.lanes.recovery = lane(true) }
      s.recoveryPeer = input.peer; s.recovered = undefined; s.recoveryAbsent = false
      s.recoveryRenewed = input.renewed === true
      s.lanes.recovery.stopped = false
      s.lanes.recovery.pending = true
      break
    case 'opened': {
      const dm = input.dm
      let row = s.rows.find(r => r.identity.id === dm.id)
      const result = fence.opened(input.id, row?.access ?? 0)
      decision = result.decision
      if (decision !== Decision.Apply) break
      if (!row) { row = { identity: dm, access: result.access, used: ++s.clock }; s.rows.push(row) }
      row.identity = { id: dm.id, kind: dm.kind, peer: dm.peer }
      const previous = row.baseline
      row.baseline = chooseDmBaseline(previous, dm)
      if (row.baseline === dm) effects.push({ type: 'baseline', dm, replace: previous === undefined })
      s.selected = dm.id; s.needsRound = true
      if (input.renewed) delete s.sendBlocks[dm.id]
      effects.push({ type: 'processed', identity: row.identity })
      trim()
      break
    }
    case 'peer_refusal':
      if (s.rows.some(row => row.identity.id === input.id) || s.selected === input.id) s.sendBlocks[input.id] = input.error
      break
    case 'access': {
      const row = s.rows.find(r => r.identity.id === input.id)
      const result = fence.access(!!row, input.revoked)
      if (result.decision === Decision.Drop) remove(input.id)
      else if (result.decision === Decision.Apply && row) replace(row, result.access)
      demand(); break
    }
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
      const rowsById = new Map(s.rows.map(row => [row.identity.id, row]))
      const returned = new Set<string>()
      const access = input.data.dms.map(dm => {
        // A duplicate of a newly added row does not belong to the request's grant lifetime.
        const token = rowsById.get(dm.id)?.access ?? (returned.has(dm.id) ? q.id : 0)
        returned.add(dm.id)
        return token
      })
      const omitted = q.ids?.filter(id => !returned.has(id)) ?? []
      const page = fence.page(q.id, access, omitted.map(id => rowsById.get(id)?.access ?? 0))
      if (page.decision === Decision.Ignore) break
      s.request = undefined
      if (page.decision === Decision.Stale) { s.queued = true; break }
      const l = s.lanes[q.lane]
      l.attempt = 0; l.retryAt = 0; l.error = false
      // Match recovery before LRU eviction, even when the match is well beyond retained rows.
      let index = 0
      for (const dm of input.data.dms) {
        if (q.lane === 'recovery' && q.recoveryPeer === s.recoveryPeer && dm.peer.id === s.recoveryPeer) {
          s.recovered = dm.id; l.done = true; l.pending = false
          s.selected = dm.id
          if (s.recoveryRenewed && dm.peer.active) delete s.sendBlocks[dm.id]
          effects.push({ type: 'recovered', id: dm.id })
        }
        const access = page.rows[index++]
        if (!access) continue
        let row = rowsById.get(dm.id)
        effects.push({ type: 'processed', identity: dm })
        if (!row) { row = { identity: dm, access, used: ++s.clock }; s.rows.push(row); rowsById.set(dm.id, row); s.needsRound = true }
        row.identity = { id: dm.id, kind: dm.kind, peer: dm.peer }
        if (dm.peer.active && s.sendBlocks[dm.id] === 'dm_peer_deactivated') delete s.sendBlocks[dm.id]
        if ('as_of_seq' in dm) {
          const previous = row.baseline
          row.baseline = chooseDmBaseline(previous, dm)
          if (row.baseline === dm) effects.push({ type: 'baseline', dm, replace: previous === undefined })
          else { s.needsRound = true; l.error = true }
        }
      }
      if (q.lane === 'held') {
        omitted.forEach((id, index) => { if (page.drops[index]) remove(id) })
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
      // Keep a selected conversation even when it is the oldest retained identity.
      trim()
      break
    }
  }
  s.error = Object.values(s.lanes).some(l => l.error)
  if (s.error) s.status = 'error'
  return { state: s, effects, decision }

  function trim() {
    if (s.rows.length <= 200) return
    const victims = s.rows.filter(r => r.identity.id !== s.selected).sort((a, b) => a.used - b.used).slice(0, s.rows.length - 200)
    const removed = new Set(victims.map(row => row.identity.id))
    s.rows = s.rows.filter(row => !removed.has(row.identity.id))
    for (const row of victims) {
      delete s.sendBlocks[row.identity.id]
      effects.push({ type: 'drop', id: row.identity.id })
    }
  }
}
