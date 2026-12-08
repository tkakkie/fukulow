import { check1487 } from '../../web/scripts/first-paint-1487-treatment.ts'
import { replacements, samples, schedule, warmups, type Mode } from './plan.ts'
import type { Attempt, Slot } from './rounds.ts'
import type { Pair, Reading } from './judge.ts'

export function selectPairs(mode: Mode, attempts: Attempt[]) {
  const result: Pair[] = []
  let index = 0
  function read(slot: Slot) {
    const row = attempts[index++]
    if (!row || row.round !== slot.round || row.cell !== slot.cell || row.stage !== slot.stage ||
        row.pair !== slot.pair || row.attempt !== slot.attempt || row.arm !== slot.arm ||
        (!!row.failure === !!row.evidence) || (row.failure && !['cache', 'fixture', 'capture'].includes(row.failure.phase))) {
      throw new Error('Missing or out-of-order navigation attempt')
    }
    return row.evidence
  }
  for (const { round, cells, order } of schedule(mode)) for (const [cellIndex, cell] of cells.entries()) {
    let remaining = replacements
    for (const stage of ['warmup', 'pair'] as const) for (let pair = 0; pair < (stage === 'warmup' ? warmups : samples); pair++) {
      for (let attempt = 0; ; attempt++) {
        const readings = {} as Pair['readings']
        for (const arm of order(cellIndex * samples + pair)) {
          const evidence = read({ round, cell: cell.id, stage, pair, attempt, arm })
          if (evidence) {
            const { failures, order } = check1487(evidence, cell.condition, stage === 'warmup')
            if (!failures.length && evidence.position1487) readings[arm] = { ...evidence.position1487, order } satisfies Reading
          }
        }
        if (readings.parent && readings.fix) {
          if (stage === 'pair') result.push({ round, cell: cell.id, pair, readings })
          break
        }
        if (remaining-- === 0) throw new Error('Pair replacements exhausted')
      }
    }
  }
  if (index !== attempts.length) throw new Error('Unexpected navigation attempts')
  return result
}
