import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { capture1487, prepare1487Browser, prime1487, route1487 } from '../../web/scripts/first-paint-1487-browser.ts'
import { check1487, type Capture1487 } from '../../web/scripts/first-paint-1487-treatment.ts'
import { arms, replacements, samples, schedule, warmups, type Arm, type Cell, type Mode } from './plan.ts'
import { createStack, root } from './stack.ts'

type Worker = Awaited<ReturnType<typeof prepare1487Browser>>
type Stack = ReturnType<typeof createStack>
type RoundArm = { stack: Stack; worker?: Worker; fingerprint?: ReturnType<Stack['check']> }
export type Slot = { round: number; cell: string; stage: 'warmup' | 'pair'; pair: number; attempt: number; arm: Arm }
export type Attempt = Slot & {
  evidence?: Capture1487
  failure?: { phase: 'cache' | 'fixture' | 'capture'; detail: string }
}

export async function runRounds(options: {
  mode: Mode | 'smoke'; images: Record<Arm, string>; output: string; signal: AbortSignal
  workloadLabel?: string
  projects: Set<string>; guard: () => void; save: (attempt: Attempt) => void; stackRecord: (record: object) => void
}) {
  const { mode, images, output, signal, guard, projects, save, stackRecord } = options
  const smoke = mode === 'smoke'
  let smokeFailed = false
  const check = () => { signal.throwIfAborted(); guard() }

  for (const round of schedule(mode)) {
    check()
    const owned = new Map<Arm, RoundArm>()
    const uuid = randomUUID()
    try {
      for (const arm of arms) {
        check()
        const dir = join(output, `r${round.round + 1}-${arm}`)
        mkdirSync(dir)
        const stack = createStack(`fp1487-${uuid}-${arm}`, images[arm], dir, options.workloadLabel)
        projects.add(stack.project)
        const entry: RoundArm = { stack }
        owned.set(arm, entry)
        const upstream = stack.start()
        check()
        const worker = entry.worker = await prepare1487Browser({ ...stack, upstream, root })
        const provenance = entry.fingerprint = stack.check()
        if (worker.upstream !== provenance.upstream || worker.upstream === worker.origin) throw new Error('Proxy route mismatch')
        stackRecord({ round: round.round, arm, project: stack.project, proxy: worker.origin, chromium: worker.chromium, ...provenance })
      }

      async function visit(cell: Cell, slot: Slot, warmContext?: Awaited<ReturnType<Worker['context']>>) {
        check()
        const worker = owned.get(slot.arm)!.worker!
        let context = warmContext
        const row: Attempt = { ...slot }
        let placementFailure: { error: unknown } | undefined
        let phase: NonNullable<Attempt['failure']>['phase'] = 'cache'
        try {
          context ??= await worker.context()
          if (slot.stage === 'pair') await prime1487(context, route1487(worker, cell.channel))
          signal.throwIfAborted()
          phase = 'fixture'
          await worker.reset()
          signal.throwIfAborted()
          phase = 'capture'
          row.evidence = await capture1487(worker, context, cell.channel, cell.condition, output, slot.pair, signal, async () => {
            try {
              const placement = await worker.placement()
              if (placement.length) stackRecord({ ...slot, placement })
            } catch (error) { placementFailure = { error } }
          })
        } catch (error) {
          row.failure = { phase, detail: String(error) }
        } finally {
          try { save(row) } finally { if (!warmContext) await context?.close() }
        }
        if (placementFailure) throw placementFailure.error
        check()
        if (row.failure || !row.evidence) return false
        const treatment = check1487(row.evidence, cell.condition, slot.stage === 'warmup')
        if (smoke) {
          const anchor = row.evidence.position1487
          console.log(JSON.stringify({ cell: cell.id, arm: slot.arm, ...treatment,
            opening: anchor?.opening, reachedCorrectPosition: anchor?.correctPositionMs != null,
            olderPages: row.evidence.observation?.requests.filter(({ path }) => path.includes('before_position=')).length,
            abort: row.evidence.startupRequests.some(read => read.fetch?.signalAborted),
            reconcile: row.evidence.observation?.requests.some(read => read.postReadyReconcile) }))
        }
        return !treatment.failures.length
      }

      for (const [cellIndex, cell] of round.cells.entries()) {
        for (const [arm, { stack, fingerprint }] of owned) {
          const evidence = stack.check()
          if (!isDeepStrictEqual(evidence, fingerprint)) throw new Error(`Stack identity or proxy route changed for ${arm}`)
          stackRecord({ round: round.round, cell: cell.id, arm, ...evidence })
        }
        const slot = { round: round.round, cell: cell.id }
        let remaining = smoke ? 0 : replacements
        const contexts: Partial<Record<Arm, Awaited<ReturnType<Worker['context']>>>> = {}
        try {
          if (!smoke) for (const arm of arms) contexts[arm] = await owned.get(arm)!.worker!.context()
          for (const stage of ['warmup', 'pair'] as const) {
            const count = stage === 'warmup' ? (smoke ? 0 : warmups) : (smoke ? 1 : samples)
            for (let pair = 0; pair < count; pair++) {
              for (let attempt = 0; ; attempt++) {
                let valid = true
                for (const arm of round.order(cellIndex * samples + pair)) {
                  if (!await visit(cell, { ...slot, stage, pair, attempt, arm }, stage === 'warmup' ? contexts[arm] : undefined)) valid = false
                }
                if (valid) break
                if (smoke) { smokeFailed = true; break }
                if (remaining-- === 0) throw new Error(`Pair replacements exhausted for ${cell.id}`)
              }
            }
          }
        } finally {
          await Promise.allSettled(Object.values(contexts).map(context => context.close()))
        }
      }
      for (const { stack, fingerprint } of owned.values()) {
        if (!isDeepStrictEqual(stack.check(), fingerprint)) throw new Error('Stack identity changed before cleanup')
      }
    } finally {
      const failures: unknown[] = []
      for (const { stack, worker } of owned.values()) {
        try { await worker?.close() } catch (error) { failures.push(error) }
        try { stack.stop(); projects.delete(stack.project) } catch (error) { failures.push(error) }
      }
      if (failures.length) throw new AggregateError(failures, 'First-paint cleanup failed')
      stackRecord({ round: round.round, cleanup: 'confirmed' })
    }
  }
  if (smokeFailed) throw new Error('Smoke treatment or capture failed')
}
