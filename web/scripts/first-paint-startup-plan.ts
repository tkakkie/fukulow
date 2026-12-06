import type { StartupFaultMode } from './first-paint-startup-fault.ts'
import { STARTUP_PATHS, STARTUP_PROFILES } from './first-paint-startup-treatment.ts'

export const STARTUP_STAGED_ARMS = ['A′', 'A″'] as const
export type StagedArm = typeof STARTUP_STAGED_ARMS[number]
export const STARTUP_ARMS = ['B', 'A', ...STARTUP_STAGED_ARMS] as const
export type StartupArm = typeof STARTUP_ARMS[number]
export const STARTUP_BASELINE_SHA = '6b425ae9821a1baa3745f5c42e1faa3520d5fd1a'
export const STARTUP_COMBINED_SHA = 'd1b834cf3cc552077483ace8cfd5ec2d60dc5b77'
export const STARTUP_PINS = {
  B: STARTUP_BASELINE_SHA,
  A: STARTUP_COMBINED_SHA,
  'A′': '0c8ff3b7ea3af0ea9ed866cb732e14f5fca23160',
  'A″': '7a7ba52fe3fff7a8b4d494666f389d2830dfb4d8',
}
export const STARTUP_REHEARSAL_LABEL = 'REHEARSAL / NOT EVIDENCE'
export const STARTUP_DIAGNOSTIC_LABEL = 'DIAGNOSTIC'
export const STARTUP_PROJECT = 'fukulow-fp1367'
export const STARTUP_PROJECTS = { B: STARTUP_PROJECT, A: `${STARTUP_PROJECT}-a`,
  'A′': `${STARTUP_PROJECT}-staged`, 'A″': `${STARTUP_PROJECT}-staged-next` }
export const STARTUP_WORKLOAD_LABEL = 'io.fukulow.first-paint-startup=1367'
export const STARTUP_SERVICES = ['app', 'db', 'migrate', 'caddy']
export const isStagedArm = (arm: unknown): arm is StagedArm => arm === 'A′' || arm === 'A″'

const conditions = {
  F0: 'none', D1: 'delay:250', D2: 'delay:1000', D3: 'delay:3000', D4: 'delay:9000',
  E1: 'status:500', E2: 'status:503', E3: 'reset', E4: 'invalid', T1: 'hang',
  'D2-T': 'delay:1000', 'T1-T': 'hang',
} as const

export type StartupCell = {
  arm: StartupArm
  condition: keyof typeof conditions
  fault: typeof conditions[keyof typeof conditions]
  faultMode: StartupFaultMode
  path: typeof STARTUP_PATHS[number]
  profile: typeof STARTUP_PROFILES[number]
}
export const timelineFault = (condition: StartupCell['condition']) => condition === 'D2-T' || condition === 'T1-T'
export const faultLabel = (mode: StartupFaultMode, timeline = false) => timeline || mode === 'all-matching-T' ? STARTUP_DIAGNOSTIC_LABEL : undefined

export function plannedStartupCells(modes: readonly StartupFaultMode[]): StartupCell[] {
  return STARTUP_ARMS.flatMap((arm) =>
    (Object.keys(conditions) as Array<keyof typeof conditions>).filter((condition) => isStagedArm(arm) || condition === 'F0')
      .flatMap((condition) => STARTUP_PATHS.flatMap((path) => STARTUP_PROFILES.flatMap((profile) =>
        (timelineFault(condition) ? modes : ['first-only'] as const)
          .map((faultMode) => ({ arm, condition, fault: conditions[condition], faultMode, path, profile }))))))
}

export const startupCells = plannedStartupCells(['first-only', 'all-matching-T'])
export const faultTarget = (cell: StartupCell) => timelineFault(cell.condition) ? 'timeline' : isStagedArm(cell.arm) ? 'list' : 'startup'
export const startupCellId = ({ arm, condition, path, profile, faultMode }: StartupCell) =>
  `${arm}-${condition}-${path === '/' ? 'root' : 'channel'}-${profile}${timelineFault(condition) ? `-${faultMode}` : ''}`
export const startupCellKey = ({ path, profile }: StartupCell) => `${path}|${profile}|warm`

export function startupGroup(cell: StartupCell, round: number): StartupCell[] {
  if (cell.arm === 'B') return [cell]
  const arms: readonly StartupArm[] = cell.condition === 'F0' ? ['A', ...STARTUP_STAGED_ARMS] : STARTUP_STAGED_ARMS
  return (round % 2 ? arms : [...arms].reverse()).map((arm) => ({ ...cell, arm }))
}

export function checkStartupPins(pins: unknown): pins is Record<StartupArm, { image: string; sha: string }> {
  if (!pins || typeof pins !== 'object' || Object.keys(pins).length !== STARTUP_ARMS.length) return false
  const configured = pins as Record<StartupArm, { image?: unknown; sha?: unknown } | undefined>
  return STARTUP_ARMS.every((arm) => configured[arm]?.sha === STARTUP_PINS[arm] &&
    typeof configured[arm]?.image === 'string' && !!configured[arm].image.trim())
}

export function validStartupFaultModes(modes: unknown): modes is StartupFaultMode[] {
  return Array.isArray(modes) && modes[0] === 'first-only' &&
    (modes.length === 1 || (modes.length === 2 && modes[1] === 'all-matching-T'))
}
