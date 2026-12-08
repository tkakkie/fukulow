import { channels } from './fixture.ts'
import { conditions1487 } from '../../web/scripts/first-paint-1487-fault.ts'

export const source = {
  parent: '83305daf2c1a14eb0b2079f2d96739772e4e48da',
  fix: '3376a2baa0a1e7bb6ac53db6affeebb1414964b1',
}
export const arms = ['parent', 'fix'] as const
export type Arm = typeof arms[number]
export type Mode = 'rehearsal' | 'formal'
export const rehearsalLabel = 'REHEARSAL / NOT EVIDENCE'
export const seed = 2816065573
export const samples = 5
export const warmups = 12
export const replacements = 5

export const cells = channels.flatMap((channel, index) => conditions1487.map(condition => ({
  id: `${channel.name}/${condition}`, channel, condition,
  bound: condition === 'superseded' ? null : index === 0 && condition === 'natural' ? 100 :
    index === 0 && condition === 'list-delayed' ? 500 : 25,
})))
export type Cell = typeof cells[number]

export function schedule(mode: Mode | 'smoke') {
  let state = seed
  const draw = () => {
    state = (Math.imul(1_664_525, state) + 1_013_904_223) >>> 0
    return state / 2 ** 32
  }
  const start = Math.floor(draw() * arms.length)
  return Array.from({ length: mode === 'formal' ? 6 : 1 }, (_, round) => {
    const order = [...cells]
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(draw() * (i + 1))
      const current = order[i]
      order[i] = order[j]
      order[j] = current
    }
    return { round, cells: order, order: (pair: number) => (start + round + pair) % 2 ? [...arms].reverse() : [...arms] }
  })
}
