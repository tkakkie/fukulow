import { expect, it } from 'vitest'
import type { StartupAttempt } from './first-paint-startup-cells.ts'
import { checkStartupInterleave, interleaveStartupGroup } from './first-paint-startup-interleave.ts'
import type { StartupArm } from './first-paint-startup-plan.ts'

const valid = (run: number) => ({ run, validityFailures: [] }) as unknown as StartupAttempt
const invalid = (run: number): StartupAttempt => ({ run, captureError: 'fixture', validityFailures: ['capture_failed'] })

it.each<{ arms: StartupArm[] }>([
  { arms: ['A', 'A′', 'A″'] }, { arms: ['A″', 'A′', 'A'] }, { arms: ['A′', 'A″'] }, { arms: ['A″', 'A′'] },
])('alternates arms $arms and finishes a replacement before moving on', async ({ arms }) => {
  const order: StartupArm[] = []
  const result = await interleaveStartupGroup(arms, async (arm, run) => {
    order.push(arm)
    return arm === arms[0] && run === 1 ? invalid(run) : valid(run)
  })
  expect(result.complete).toBe(true)
  expect(order).toEqual([arms[0], ...Array.from({ length: 5 }, () => arms).flat()])
  expect(checkStartupInterleave(result.attempts, arms)).toBe(true)
  expect(checkStartupInterleave(result.attempts, [...arms].reverse())).toBe(false)
  result.attempts[arms[1]]![0].interleaveIndex = 1
  expect(checkStartupInterleave(result.attempts, arms)).toBe(false)
})

it('stops a paired cell once one arm exhausts the unchanged replacement allowance', async () => {
  const arms: StartupArm[] = ['A', 'A′', 'A″']
  const result = await interleaveStartupGroup(arms, async (arm, run) => arm === 'A′' ? invalid(run) : valid(run))
  expect(result.complete).toBe(false)
  expect(result.attempts.A).toHaveLength(1)
  expect(result.attempts['A′']).toHaveLength(6)
  expect(result.attempts['A″']).toEqual([])
  expect(checkStartupInterleave(result.attempts, arms)).toBe(false)
})
