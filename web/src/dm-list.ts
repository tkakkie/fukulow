import {
  DmBaselineChange as Baseline, DmFenceDecision as Decision, DmFenceInput as Input,
  DmRowEffect as Tag, WasmDmFence,
} from '../wasm/fukulow_client_core'
import type { Dm, DmChanges, DmDiscovery, DmList } from './api-schema'

export { Decision as DmFenceDecision }

export type DmPeerBlock = 'dm_peer_deactivated' | 'dm_peer_access_lapsed'
export type DmRow = { identity: DmDiscovery; baseline?: Dm }
export type DmRowEffect =
  | { type: 'baseline'; dm: Dm; replace: boolean }
  | { type: 'drop'; id: string }
  | { type: 'processed'; identity: DmDiscovery }
  | { type: 'recovered'; id: string }

const lanes = ['delta', 'coverage', 'held', 'browse', 'recovery'] as const
const drawScale = 2 ** 52
export type DmLane = typeof lanes[number]
export type DmRequest = { id: number; lane: DmLane; cursor?: string; ids?: string[]; recoveryPeer?: string }
type LaneView = { cursor?: string; retryAt: number; attempt: number; pending: boolean; done: boolean; stopped: boolean; error: boolean }
export type DmListState = {
  rows: DmRow[]; selected: string | null; sendBlocks: Record<string, DmPeerBlock>
  lanes: Record<DmLane, LaneView>; round: string[][]
  budget: number; request?: DmRequest; queued: boolean; paused: boolean; closed: boolean
  recoveryPeer?: string; recovered?: string; recoveryAbsent: boolean
  status: 'loading' | 'ready' | 'error'; error: boolean
  noticeDelta: 'idle' | 'armed' | 'spent'
}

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
  | { type: 'failure'; request: DmRequest; now: number; after: number; draw: number; terminal: boolean; stop?: boolean }
  | { type: 'open_failure'; id: number; stop: boolean }

export type DmEffect = DmRowEffect | { type: 'request'; request: DmRequest } | { type: 'close' }

export function createDmList(paused = false) {
  const core = new WasmDmFence(paused)
  const slots = new Map<string, number>(), ids = new Map<number, string>()
  const free: number[] = []
  let cursors = new Map<number, string>()
  let state: DmListState

  function slot(id: string): number {
    const existing = slots.get(id)
    if (existing !== undefined) return existing
    const value = free.pop() ?? slots.size + 1
    slots.set(id, value); ids.set(value, id)
    return value
  }

  function encode(dm: DmDiscovery | Dm, peer = 0) {
    return [slot(dm.id), Number(dm.peer.active), peer, ...('as_of_seq' in dm
      ? [dm.as_of_seq, dm.read_seq, dm.unread_count, dm.main_unread_count, dm.mention_unread_count]
      : [-1, 0, 0, 0, 0])]
  }

  const call = (code: Input, fields: number[] = []) => core.step(code, new Float64Array(fields))

  function apply(code: Input, output: Float64Array, entries: readonly (DmDiscovery | Dm)[] = [], incoming?: [number, string]) {
    const decision: Decision = output[output.length - 1]
    const [ticket, lane, batchLength] = output
    let i = 3 + batchLength
    const batch = output.subarray(3, i)
    const roundLength = output[i++]
    const frozen = new Set(output.subarray(i, i + roundLength))
    const round = Array.from(frozen, id => ids.get(id)!)
    i += roundLength

    const peer = output[i++], recovered = output[i++]
    const view: DmListState = {
      rows: state?.rows ?? [],
      selected: state?.selected ?? null,
      sendBlocks: { ...state?.sendBlocks },
      request: state?.request,
      closed: state?.closed ?? false,
      recoveryPeer: ids.get(peer),
      recovered: ids.get(recovered),
      recoveryAbsent: Boolean(output[i++]),
      queued: Boolean(output[i++]),
      paused: Boolean(output[i++]),
      status: (['loading', 'ready', 'error'] as const)[output[i++]],
      budget: output[i++],
      noticeDelta: (['idle', 'armed', 'spent'] as const)[output[i++]],
      round: [],
      lanes: {} as DmListState['lanes'],
      error: false,
    }
    for (let start = 0; start < round.length; start += 50) view.round.push(round.slice(start, start + 50))

    const nextCursors = new Map<number, string>()
    // Each flag occupies five bits in lane order.
    const flags = output[i++]
    for (let index = 0; index < lanes.length; index++) {
      const name = lanes[index]
      const key = output[i++], retryAt = output[i++], attempt = output[i++]
      const laneFlags = flags >>> index
      const cursor = key === incoming?.[0] ? incoming[1] : cursors.get(key)
      if (cursor !== undefined) nextCursors.set(key, cursor)
      const error = Boolean(laneFlags & (1 << 15))
      view.error ||= error
      view.lanes[name] = { cursor, retryAt, attempt, pending: Boolean(laneFlags & 1), done: Boolean(laneFlags & (1 << 5)), stopped: Boolean(laneFlags & (1 << 10)), error }
    }
    cursors = nextCursors

    const effects: DmEffect[] = []
    const rows = new Map(view.rows.map(row => [row.identity.id, row]))
    while (i < output.length - 1) {
      const tag: Tag = output[i++]
      const key = output[i++]
      if (tag === Tag.Row) {
        const dm = entries[key]!
        const change: Baseline = output[i++]
        const { id, kind, peer } = dm
        const identity = { id, kind, peer }
        const previous = rows.get(id)
        const accepted = (change === Baseline.Replace || change === Baseline.Merge) && 'as_of_seq' in dm
        rows.set(id, { identity, baseline: accepted ? dm : previous?.baseline })
        if (code !== Input.Opened) effects.push({ type: 'processed', identity: dm })
        if (accepted) effects.push({ type: 'baseline', dm, replace: change === Baseline.Replace })
        if (code === Input.Opened) effects.push({ type: 'processed', identity })
        continue
      }
      const id = ids.get(key)!
      switch (tag) {
        case Tag.Select:
          view.selected = key === 0 ? null : id
          break
        case Tag.Invalidate:
          rows.set(id, { ...rows.get(id)!, baseline: undefined })
          effects.push({ type: 'drop', id })
          break
        case Tag.Drop:
          rows.delete(id)
          delete view.sendBlocks[id]
          effects.push({ type: 'drop', id })
          break
        case Tag.Block: {
          const block = output[i++]
          if (block === 0) delete view.sendBlocks[id]
          else view.sendBlocks[id] = block === 1 ? 'dm_peer_deactivated' : 'dm_peer_access_lapsed'
          break
        }
        case Tag.Recovered:
          view.selected = id
          effects.push({ type: 'recovered', id })
          break
      }
    }

    if (decision === Decision.Reset) view.sendBlocks = {}
    view.closed ||= decision === Decision.Close
    view.rows = [...rows.values()]
    if (view.closed || decision === Decision.Reset || decision === Decision.Apply && code === Input.Pause
      || decision !== Decision.Ignore && (code === Input.Page || code === Input.ListFailed)) {
      view.request = undefined
    }
    if (code === Input.Wake && ticket) {
      const name = lanes[lane]
      const request: DmRequest = { id: ticket, lane: name,
        cursor: view.lanes[name].cursor,
        ...(batchLength ? { ids: Array.from(batch, id => ids.get(id)!) } : {}),
        ...(name === 'recovery' ? { recoveryPeer: view.recoveryPeer } : {}),
      }
      view.request = request
      effects.push({ type: 'request', request })
    }
    if (decision === Decision.Close) effects.push({ type: 'close' })
    for (const [id, value] of slots) {
      if (id === view.selected || rows.has(id) || Object.hasOwn(view.sendBlocks, id)
        || frozen.has(value) || value === peer || value === recovered) continue
      slots.delete(id); ids.delete(value); free.push(value)
    }
    state = view
    return { state, effects, decision }
  }

  function step(input: DmInput) {
    switch (input.type) {
      case 'demand':
        return apply(Input.Demand, call(Input.Demand, [
          Number(input.boundary), Number(input.periodic === true), Number(input.notice === true),
          ...(input.boundary ? state.rows.filter(row => input.replace.includes(row.identity.id)).map(row => slot(row.identity.id)) : []),
        ]))
      case 'select': return apply(Input.Select, call(Input.Select, [input.id === null ? 0 : slot(input.id)]))
      case 'browse': return apply(Input.Browse, call(Input.Browse))
      case 'recover': return apply(Input.Recover, call(Input.Recover, [slot(input.peer), Number(input.renewed === true)]))
      case 'opened': return apply(Input.Opened, call(Input.Opened, [input.id, Number(input.renewed === true), ...encode(input.dm)]), [input.dm])
      case 'peer_refusal': return apply(Input.PeerRefusal, call(Input.PeerRefusal, [slot(input.id), input.error === 'dm_peer_deactivated' ? 1 : 2]))
      case 'access': return apply(Input.Access, call(Input.Access, [slot(input.id), Number(input.revoked)]))
      case 'pause': return apply(Input.Pause, call(Input.Pause))
      case 'resume': return apply(Input.Resume, call(Input.Resume))
      case 'close': return apply(Input.Close, call(Input.Close))
      case 'history_reset': return apply(Input.Reset, call(Input.Reset))
      case 'wake': return apply(Input.Wake, call(Input.Wake, [input.now]))
      case 'result': {
        const { dms, next_cursor: cursor } = input.data
        // At most four continuations are live. Use a spare key for the incoming cursor.
        let key = cursor === null ? 0 : 1
        if (key !== 0) {
          while (cursors.has(key)) key++
        }
        const done = 'caught_up' in input.data ? input.data.caught_up : cursor === null
        const fields = [input.request.id, key, Number(done), ...dms.flatMap(dm => encode(dm, slots.get(dm.peer.id)))]
        return apply(Input.Page, call(Input.Page, fields), dms, cursor === null ? undefined : [key, cursor])
      }
      case 'failure': {
        const draw = Math.round(input.draw * drawScale)
        if (!Number.isSafeInteger(draw) || input.draw < 0 || input.draw > 1) throw new RangeError('Invalid DM retry draw')
        return apply(Input.ListFailed, call(Input.ListFailed, [
          input.request.id, Number(input.stop === true), Number(input.terminal), input.now, input.after, draw,
        ]))
      }
      case 'open_failure': return apply(Input.OpenFailed, call(Input.OpenFailed, [input.id, Number(input.stop)]))
    }
  }

  apply(Input.View, call(Input.View))
  return {
    get: () => state,
    nextWake(now: number) {
      const next = core.next_wake(now)
      return next === Infinity ? undefined : next
    },
    startOpen: () => call(Input.StartOpen)[0] || undefined,
    step,
  }
}
