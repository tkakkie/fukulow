import { expect, it } from 'vitest'
import type { StartupAttempt } from './first-paint-startup-cells.ts'
import { checkStartupF0Interleave, interleaveStartupF0 } from './first-paint-startup-interleave.ts'

const valid = (run: number) => ({ run, validityFailures: [] }) as unknown as StartupAttempt
const invalid = (run: number): StartupAttempt => ({ run, captureError: 'fixture', validityFailures: ['capture_failed'] })

it.each(['A', 'A′'] as const)('alternates F0 arms starting with %s and replaces a failure before moving to the other arm', async (first) => {
  const second = first === 'A' ? 'A′' : 'A'
  const order: string[] = []
  const result = await interleaveStartupF0(first, async (arm, run) => {
    order.push(arm)
    return arm === first && run === 1 ? invalid(run) : valid(run)
  })
  expect(result.complete).toBe(true)
  expect(order).toEqual([first, first, second, first, second, first, second, first, second, first, second])
  const { A, 'A′': staged } = result.attempts
  expect(checkStartupF0Interleave(A, staged, first)).toBe(true)
  expect(checkStartupF0Interleave(A, staged, second)).toBe(false)
  expect(checkStartupF0Interleave(A, staged.map((run) => ({ ...run, interleaveIndex: 1 })), first)).toBe(false)
})

it('stops a paired cell once one arm exhausts the unchanged replacement allowance', async () => {
  const result = await interleaveStartupF0('A', async (_arm, run) => invalid(run))
  expect(result.complete).toBe(false)
  expect(result.attempts.A).toHaveLength(6)
  expect(result.attempts['A′']).toEqual([])
  expect(checkStartupF0Interleave(result.attempts.A, result.attempts['A′'], 'A')).toBe(false)
})
