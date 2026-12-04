import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { appendRecord, stamp } from './artifacts.ts'
import { maxReplacements, workUnits, type Block, type Unit } from './plan.ts'
import { wrongMaskExit } from './placement.ts'
import type { createObserver, Reject } from './validity.ts'

export type Worker = (out: string, unit: Unit) => Promise<{ code: number | null; signal: NodeJS.Signals | null }>

export async function runPilotBlocks(out: string, plan: Block[], observer: ReturnType<typeof createObserver>, run: Worker) {
  const retained: string[] = []
  let replacements = 0
  for (const block of plan) {
    const blockId = `${block.kind}-${block.number}`
    for (let attempt = 1; ; attempt++) {
      const id = `${blockId}-attempt-${attempt}`
      const dir = join(out, id)
      mkdirSync(dir)
      const units = workUnits(block)
      const log = join(out, 'attempts.jsonl')
      const external: Reject[] = []
      let start
      appendRecord(log, { id, blockId, attempt, event: 'conditioning', at: stamp(), units })
      try {
        await observer.condition()
        const stop = observer.watch()
        start = stamp()
        let end
        try {
          appendRecord(log, { id, event: 'started', at: start })
          observer.boundary()
          for (const [index, unit] of units.entries()) {
            const unitOut = join(dir, `${index + 1}-${unit.lane}`)
            mkdirSync(unitOut)
            appendRecord(log, { id, event: 'unit-start', at: stamp(), unit, index })
            const exit = await run(unitOut, unit)
            appendRecord(log, { id, event: 'unit-end', at: stamp(), unit, index, ...exit })
            if (exit.code === wrongMaskExit) {
              const { evidence } = JSON.parse(readFileSync(join(unitOut, 'wrong-mask.json'), 'utf8'))
              if (typeof evidence !== 'string' || !evidence) throw new Error('Missing CPU mask evidence')
              external.push({ reason: 'wrong-cpu-mask', evidence })
              break
            }
            if (exit.code !== 0) throw new Error(`${id} unit ${index + 1} exited ${exit.code ?? exit.signal}`)
          }
          end = stamp()
          observer.boundary()
        } finally {
          stop()
        }
        const reasons = [...external, ...observer.reasons({ start, end })]
        if (!reasons.length) {
          retained.push(id)
          appendRecord(log, { id, event: 'retained', start, end, at: end })
          break
        }
        const replacement = replacements < maxReplacements ? `${blockId}-attempt-${attempt + 1}` : null
        appendRecord(log, { id, event: 'rejected', start, end, at: end, reasons, replacement })
        if (!replacement) throw new Error('Pilot whole-block replacement limit reached')
        replacements++
      } catch (error) {
        appendRecord(log, { id, event: 'stopped', start, at: stamp(), error: String(error) })
        throw error
      }
    }
  }
  return retained
}
