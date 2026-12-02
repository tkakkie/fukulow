import {
  DmBaselineChange as Baseline, DmFenceDecision as Decision, DmFenceInput as Input,
  DmRowEffect as Tag, WasmDmFence,
} from '../wasm/fukulow_client_core'
import type { Dm, DmDiscovery } from './api-schema'

export { Decision as DmFenceDecision }

export type DmPeerBlock = 'dm_peer_deactivated' | 'dm_peer_access_lapsed'
export type DmRow = { identity: DmDiscovery; baseline?: Dm }
export type DmRowsView = {
  rows: DmRow[]; selected: string | null; sendBlocks: Record<string, DmPeerBlock>
}
export type DmRowEffect =
  | { type: 'baseline'; dm: Dm; replace: boolean }
  | { type: 'drop'; id: string }
  | { type: 'processed'; identity: DmDiscovery }
  | { type: 'recovered'; id: string }

export function createDmFence(paused: boolean) {
  const core = new WasmDmFence(paused)
  // Slots cover only retained views and the current transition. Scheduling keeps string IDs.
  const slots = new Map<string, number>(), ids = new Map<number, string>()
  const free: number[] = []
  function slot(id: string): number {
    const existing = slots.get(id)
    if (existing !== undefined) return existing
    const value = free.pop() ?? slots.size + 1
    slots.set(id, value); ids.set(value, id)
    return value
  }
  function prune(view: DmRowsView, rows: ReadonlyMap<string, DmRow>) {
    for (const [id, value] of slots) {
      if (id === view.selected || rows.has(id) || Object.hasOwn(view.sendBlocks, id)) continue
      slots.delete(id); ids.delete(value); free.push(value)
    }
  }

  const step = (input: Input, fields: number[] = []) => core.step(input, new Float64Array(fields))
  const outcome = (effects: Float64Array): Decision => effects[effects.length - 1]
  const decision = (input: Input, fields?: number[]): Decision => outcome(step(input, fields))
  const start = (input: Input) => {
    const effects = step(input)
    return outcome(effects) === Decision.Apply ? effects[0] : undefined
  }

  function encode(dm: DmDiscovery | Dm, recovery: number) {
    return [slot(dm.id), Number(dm.peer.active), recovery, ...('as_of_seq' in dm
      ? [dm.as_of_seq, dm.read_seq, dm.unread_count, dm.main_unread_count, dm.mention_unread_count]
      : [-1, 0, 0, 0, 0])]
  }
  function apply(view: DmRowsView, output: Float64Array, entries: readonly (DmDiscovery | Dm)[] = [], opened = false) {
    const decision = outcome(output)
    const effects: DmRowEffect[] = []
    let inserted = false, rejected = false
    const rows = new Map(view.rows.map(row => [row.identity.id, row]))
    for (let i = 0; i < output.length - 1;) {
      const tag: Tag = output[i++]
      const key = output[i++]
      if (tag === Tag.Row) {
        const dm = entries[key]!
        const change: Baseline = output[i++]
        if (output[i++]) inserted = true
        const { id, kind, peer } = dm
        const identity = { id, kind, peer }
        const previous = rows.get(id)
        const accepted = (change === Baseline.Replace || change === Baseline.Merge) && 'as_of_seq' in dm
        rows.set(id, { identity, baseline: accepted ? dm : previous?.baseline })
        if (change === Baseline.Rejected) rejected = true
        if (!opened) effects.push({ type: 'processed', identity: dm })
        if (accepted) effects.push({ type: 'baseline', dm, replace: change === Baseline.Replace })
        if (opened) effects.push({ type: 'processed', identity })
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
    view.rows = [...rows.values()]
    prune(view, rows)
    return { decision, effects, inserted, rejected }
  }
  return {
    replace(view: DmRowsView, replace: string[]) {
      const retained = view.rows.filter(row => replace.includes(row.identity.id))
      return apply(view, step(Input.Boundary, retained.map(row => slot(row.identity.id))))
    },
    boundary: () => decision(Input.Boundary),
    access: (view: DmRowsView, id: string, revoked: boolean) =>
      apply(view, step(Input.Access, [slot(id), Number(revoked)])),
    select: (view: DmRowsView, id: string | null) =>
      apply(view, step(Input.Select, [id === null ? 0 : slot(id)])),
    refuse: (view: DmRowsView, id: string, error: DmPeerBlock) =>
      apply(view, step(Input.PeerRefusal, [slot(id), error === 'dm_peer_deactivated' ? 1 : 2])),
    pause: () => decision(Input.Pause),
    resume: () => decision(Input.Resume),
    close: () => decision(Input.Close),
    reset: (view: DmRowsView) => apply(view, step(Input.Reset)),
    startList: () => start(Input.StartList),
    startOpen: () => start(Input.StartOpen),
    page(view: DmRowsView, id: number, rows: readonly (DmDiscovery | Dm)[], held: string[], recoveryPeer: string | undefined, renewed: boolean) {
      const fields = [id, rows.length, ...rows.flatMap(dm => encode(dm, dm.peer.id === recoveryPeer ? (renewed ? 2 : 1) : 0)), ...held.map(slot)]
      return apply(view, step(Input.Page, fields), rows)
    },
    opened: (view: DmRowsView, id: number, dm: Dm, renewed: boolean) =>
      apply(view, step(Input.Opened, [id, Number(renewed), ...encode(dm, 0)]), [dm], true),
    failList: (id: number, terminal: boolean) => decision(Input.ListFailed, [id, Number(terminal)]),
    failOpen: (id: number, terminal: boolean) => decision(Input.OpenFailed, [id, Number(terminal)]),
  }
}
