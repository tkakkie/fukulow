export const pilotNode = '26.13.1'
export const parentSha = '0181a1e9e3bca34c932b9fa68a93a394d35d6623'
export const parentImage = 'fukulow-wasm-cap:p-0181a1e9e3bc'
export const parentImageId = 'sha256:250b3715a6a5ba9a13d0f23a814d8814250685dd7156128517cb14e5740ba3b4'
export const browserVersion = '159.0.8154.6'
export const projectPrefix = 'fukulow-wasm-cap-pilot'
export const workloadLabel = 'io.fukulow.probe=1308-pilot'
export const databaseWarmups = 12
export const maxReplacements = 1

export const cells = [
  ['/', 'unthrottled'],
  ['/o/:org/c/:channel', 'unthrottled'],
  ['/o/:org/c/:channel', 'throttled'],
  ['/', 'throttled'],
] as const

type Lane = 'X' | 'Y'
type TraceOrder = readonly ['trace', 'control'] | readonly ['control', 'trace']
type Paint = { lane: Lane; count: number; cellOrder: number[]; traceOrder?: TraceOrder }
type Receive = { lane: Lane; count: number; trace: boolean }
export type Block =
  | { kind: 'paint'; number: number; work: Paint[] }
  | { kind: 'receive'; number: number; work: Receive[] }
export type Unit = ({ kind: 'paint' } & Paint) | ({ kind: 'receive' } & Receive)

export function pilotPlan(rehearsal = false): Block[] {
  const paint = Array.from({ length: rehearsal ? 1 : 4 }, (_, index): Block => {
    const order: Lane[] = rehearsal ? ['X', 'Y'] : index % 2 ? ['Y', 'X', 'X', 'Y'] : ['X', 'Y', 'Y', 'X']
    return {
      kind: 'paint', number: index + 1,
      work: order.map((lane, position) => ({
        lane, count: rehearsal ? 1 : 20,
        cellOrder: cells.map((_, cell) => (index + cell) % cells.length),
        ...(order.lastIndexOf(lane) === position
          ? { traceOrder: (lane === 'X') === (index % 2 === 0) ? ['trace', 'control'] : ['control', 'trace'] }
          : {}),
      })),
    }
  })
  const receive = Array.from({ length: rehearsal ? 1 : 5 }, (_, index): Block => {
    const layout: [Lane, boolean][] = rehearsal || index === 2
      ? [['X', false], ['X', true], ['Y', true], ['Y', false]]
      : index % 2 ? [['Y', false], ['X', false]] : [['X', false], ['Y', false]]
    return { kind: 'receive', number: index + 1, work: layout.map(([lane, trace]) => ({ lane, trace, count: rehearsal ? 1 : 500 })) }
  })
  return [...paint, ...receive]
}

export function workUnits(block: Block): Unit[] {
  return block.kind === 'paint'
    ? block.work.map(work => ({ kind: 'paint', ...work }))
    : block.work.map(work => ({ kind: 'receive', ...work }))
}
