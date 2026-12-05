import { STARTUP_PATHS, STARTUP_PROFILES } from './first-paint-startup-treatment.ts'

export const STARTUP_ARMS = ['B', 'A', 'A′'] as const
export type StartupArm = typeof STARTUP_ARMS[number]
export const STARTUP_BASELINE_SHA = '6b425ae9821a1baa3745f5c42e1faa3520d5fd1a'
export const STARTUP_COMBINED_SHA = 'd1b834cf3cc552077483ace8cfd5ec2d60dc5b77'
export const STARTUP_REHEARSAL_LABEL = 'REHEARSAL / NOT EVIDENCE'

const conditions = {
  F0: 'none', D1: 'delay:250', D2: 'delay:1000', D3: 'delay:3000', D4: 'delay:9000',
  E1: 'status:500', E2: 'status:503', E3: 'reset', E4: 'invalid', T1: 'hang',
  'D2-T': 'delay:1000', 'T1-T': 'hang',
} as const

export const startupCells = STARTUP_ARMS.flatMap((arm) =>
  (Object.keys(conditions) as Array<keyof typeof conditions>).filter((condition) => arm === 'A′' || condition === 'F0')
    .flatMap((condition) => STARTUP_PATHS.flatMap((path) =>
      STARTUP_PROFILES.map((profile) => ({ arm, condition, fault: conditions[condition], path, profile })),
    )),
)
export type StartupCell = typeof startupCells[number]
export const timelineFault = (condition: StartupCell['condition']) => condition === 'D2-T' || condition === 'T1-T'
export const faultTarget = (cell: StartupCell) => timelineFault(cell.condition) ? 'timeline' : cell.arm === 'A′' ? 'list' : 'startup'
export const startupCellId = ({ arm, condition, path, profile }: StartupCell) =>
  `${arm}-${condition}-${path === '/' ? 'root' : 'channel'}-${profile}`
export const startupCellKey = ({ path, profile }: StartupCell) => `${path}|${profile}|warm`
export const isF0Pair = ({ arm, condition }: StartupCell) => arm !== 'B' && condition === 'F0'

export function pairedStartupCell(cell: StartupCell): StartupCell {
  return { ...cell, arm: cell.arm === 'A' ? 'A′' : 'A' }
}
