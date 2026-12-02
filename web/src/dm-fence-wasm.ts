import { DmFenceDecision as Decision, DmFenceInput as Input, WasmDmFence } from '../wasm/fukulow_client_core'

export { Decision as DmFenceDecision }

export function createDmFence(paused: boolean) {
  const core = new WasmDmFence(paused)
  const step = (input: Input, fields: number[] = []) => core.step(input, new Float64Array(fields))
  // Each reply ends with its decision. The preceding fields are the issued tokens or page effects.
  const outcome = (effects: Float64Array): Decision => effects[effects.length - 1]
  const decision = (input: Input, fields?: number[]): Decision => outcome(step(input, fields))
  const start = (input: Input) => {
    const effects = step(input)
    return outcome(effects) === Decision.Apply ? effects[0] : undefined
  }
  return {
    replace: (count: number) => step(Input.Boundary, [count]).subarray(0, -1),
    access(retained: boolean, revoked: boolean) {
      const effects = step(Input.Access, [Number(retained), Number(revoked)])
      return { decision: outcome(effects), access: effects[0] }
    },
    pause: () => decision(Input.Pause),
    resume: () => decision(Input.Resume),
    close: () => decision(Input.Close),
    reset: () => decision(Input.Reset),
    startList: () => start(Input.StartList),
    startOpen: () => start(Input.StartOpen),
    page(id: number, rows: number[], omitted: number[]) {
      const effects = step(Input.Page, [id, rows.length, ...rows, ...omitted])
      return { decision: outcome(effects), rows: effects.subarray(0, Math.min(rows.length, effects.length - 1)), drops: effects.subarray(rows.length, -1) }
    },
    opened(id: number, access: number) {
      const effects = step(Input.Opened, [id, access])
      return { decision: outcome(effects), access: effects[0] }
    },
    failList: (id: number, terminal: boolean) => decision(Input.ListFailed, [id, Number(terminal)]),
    failOpen: (id: number, terminal: boolean) => decision(Input.OpenFailed, [id, Number(terminal)]),
  }
}
