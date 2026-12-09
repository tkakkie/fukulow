import { summarizeWasmInit } from './first-paint-startup-init.ts'
import { mkdir } from 'node:fs/promises'
import { errors, type Browser, type BrowserContext, type Page } from '@playwright/test'
import type { NetworkProfile } from './first-paint.ts'
import { captureStartupNavigation, type StartupArm } from './first-paint-startup-capture.ts'
import { parseStartupFault, type StartupFaultTarget, type StartupFaultMode, type startStartupProxy } from './first-paint-startup-fault.ts'
import {
  STARTUP_PATHS, STARTUP_PROFILES,
  type StartupProfile,
} from './first-paint-startup-treatment.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'
import { faultLabel, isStagedArm, STARTUP_ARMS, STARTUP_REHEARSAL_LABEL } from './first-paint-startup-plan.ts'
import type { VerifyStartupAffinity } from './first-paint-startup-affinity-receipt.ts'
import { cappedStartupTimes } from './first-paint-startup-stats.ts'

type Path = { label: typeof STARTUP_PATHS[number]; path: string }
type StartupRun = Awaited<ReturnType<typeof captureStartupNavigation>>
export type StartupAttempt = ((StartupRun & ReturnType<typeof scoreStartupNavigation>) |
  { run: number; captureError: string; validityFailures: ['capture_failed'] }) & { interleaveIndex?: number }
export const SCORED_NAVIGATIONS = 5
export const STARTUP_WARMUPS = 12
export const MAX_NAVIGATION_REPLACEMENTS = 5
export const STARTUP_FAULT_REVISION = 6

export function startupCaptureConfig(env: NodeJS.ProcessEnv) {
  const fault = parseStartupFault(env.FIRST_PAINT_STARTUP_FAULT)
  if (!fault) return undefined
  const scenario = env.FIRST_PAINT_SCENARIO?.trim() || 'load'
  const path = STARTUP_PATHS.find((value) => value === scenario)
  if (!path && scenario !== 'load') throw new Error('Startup capture requires FIRST_PAINT_SCENARIO=load, /, or /o/:org/c/:channel')
  const profile = STARTUP_PROFILES.find((value) => value === env.FIRST_PAINT_STARTUP_PROFILE)
  if (env.FIRST_PAINT_STARTUP_PROFILE !== undefined && !profile) {
    throw new Error('FIRST_PAINT_STARTUP_PROFILE must be unthrottled or throttled')
  }
  if (env.FIRST_PAINT_RTT_MS?.trim()) throw new Error('Startup capture requires the standard CDP network profiles')
  const arm = env.FIRST_PAINT_STARTUP_ARM
  if (arm !== undefined && !STARTUP_ARMS.some((expected) => expected === arm)) throw new Error('Invalid FIRST_PAINT_STARTUP_ARM')
  const target = env.FIRST_PAINT_STARTUP_TARGET
  if (target !== undefined && target !== 'startup' && target !== 'list' && target !== 'timeline') {
    throw new Error('Invalid FIRST_PAINT_STARTUP_TARGET')
  }
  if (isStagedArm(arm) !== (target === 'list' || target === 'timeline')) throw new Error('Staged arm requires a staged fault target')
  const mode = env.FIRST_PAINT_STARTUP_MODE
  if (mode !== undefined && mode !== '--rehearsal' && mode !== '--formal') throw new Error('Invalid FIRST_PAINT_STARTUP_MODE')
  if ((target === undefined) !== (mode === undefined)) throw new Error('Startup matrix mode and fault target must be specified together')
  if (arm === 'B' && fault.kind !== 'none') throw new Error('Startup Arm B requires FIRST_PAINT_STARTUP_FAULT=none')
  const rawFaultMode = env.FIRST_PAINT_STARTUP_FAULT_MODE
  if ((mode && !rawFaultMode) || (rawFaultMode && rawFaultMode !== 'first-only' && rawFaultMode !== 'all-matching-T') ||
      (rawFaultMode === 'all-matching-T' && (target !== 'timeline' || !['delay', 'hang'].includes(fault.kind)))) {
    throw new Error('Invalid FIRST_PAINT_STARTUP_FAULT_MODE')
  }
  const faultMode: StartupFaultMode = rawFaultMode === 'all-matching-T' ? rawFaultMode : 'first-only'
  return { fault, faultMode, path, profile, arm: (arm ?? 'A') as StartupArm, target: target as StartupFaultTarget | undefined, mode }
}

export async function replaceStartupNavigations(target: number, navigate: (attempt: number) => Promise<StartupAttempt>) {
  const runs: StartupAttempt[] = []
  let valid = 0
  for (let attempt = 1; valid < target && runs.length - valid <= MAX_NAVIGATION_REPLACEMENTS; attempt++) {
    const result = await navigate(attempt)
    runs.push(result)
    if (!result.validityFailures.length) valid++
  }
  return runs
}

export function validStartupRuns(runs: readonly StartupAttempt[]) {
  return runs.filter((run): run is StartupRun & ReturnType<typeof scoreStartupNavigation> & { validityFailures: [] } =>
    'timelineVisibleMs' in run && run.validityFailures.length === 0)
}

export function summarizeStartupCell(pathLabel: Path['label'], path: string, network: StartupProfile, runs: StartupAttempt[]) {
  const valid = validStartupRuns(runs)
  return {
    pathLabel, path, network, cache: 'warm', runs: runs.length,
    validRuns: valid.length, reachedRuns: valid.filter((run) => run.reachedTimeline).length,
    wasmInitMs: summarizeWasmInit(valid.map((run) => run.wasmInitMs)),
    fcpMs: cappedStartupTimes(valid.map((run) => run.fcpMs)),
    timelineVisibleMs: cappedStartupTimes(valid.map((run) => run.timelineVisibleMs)),
  }
}

export async function primeStartupCache(context: BrowserContext, url: string, preparePage: (page: Page) => Promise<unknown>,
  beforeClose?: (outcome: 'ready' | 'load-incomplete' | 'assets-timeout') => Promise<void>) {
  const page = await context.newPage()
  let outcome: Parameters<NonNullable<typeof beforeClose>>[0] = 'load-incomplete'
  try {
    await preparePage(page)
    const response = await page.goto(url, { waitUntil: 'load', timeout: 20_000 }).catch((error) => {
      if (error instanceof errors.TimeoutError) return null
      throw error
    })
    // Score the next navigation even if the product failed to boot during priming.
    if (!response?.ok()) return
    outcome = 'assets-timeout'
    try {
      await page.waitForFunction(() => {
        const paths = performance.getEntriesByType('resource').map(({ name }) => new URL(name).pathname)
        return ['.js', '.css', '.wasm'].every((suffix) => paths.some((path) => path.startsWith('/assets/') && path.endsWith(suffix)))
      }, undefined, { timeout: 5_000 })
      outcome = 'ready'
    } catch (error) {
      if (!(error instanceof errors.TimeoutError)) throw error
    }
  } finally {
    try { if (beforeClose) await beforeClose(outcome) } finally { await page.close() }
  }
}

export async function prepareStartupFaultCells(options: {
  config: NonNullable<ReturnType<typeof startupCaptureConfig>>
  paths: Path[]
  profiles: NetworkProfile[]
  browser: Browser
  contextOptions: Parameters<Browser['newContext']>[0]
  proxy: Awaited<ReturnType<typeof startStartupProxy>>
  output: string
  runsPerCell: number
  verifyAffinity?: VerifyStartupAffinity
  prime: (context: BrowserContext, path: string, network: NetworkProfile) => Promise<unknown>
  preparePage: (page: Page, network: NetworkProfile) => Promise<Parameters<typeof captureStartupNavigation>[0]['cdp']>
}) {
  const { config, profiles, paths, proxy } = options
  const screenshotDir = 'startup-screenshots'
  await mkdir(`${options.output}/${screenshotDir}`, { recursive: true })
  const cells = profiles.flatMap((network) => {
    const profile = STARTUP_PROFILES.find((value) => value === network.label)
    if (!profile || (config.profile && config.profile !== profile)) return []
    return paths.filter((path) => !config.path || config.path === path.label).map((path) => {
      const capture = async <T>(run: number, result: (evidence: StartupRun) => T, captureError: (error: unknown) => T): Promise<T> => {
        let context: BrowserContext | undefined
        let capturing = false
        try {
          context = await options.browser.newContext(options.contextOptions)
          await options.prime(context, path.path, network)
          const page = await context.newPage()
          if (options.verifyAffinity) await options.verifyAffinity('page-setup', run)
          const cdp = await options.preparePage(page, network)
          capturing = true
          const evidence = await captureStartupNavigation({
            page, cdp, url: `${proxy.origin}${path.path}`, run, output: options.output, proxy, appliedProfile: network.cdp,
            observationArm: config.mode ? config.arm : undefined,
            screenshotPrefix: `${screenshotDir}/${path.label === '/' ? 'root' : 'channel'}-${profile}-${run}`,
          })
          return result(evidence)
        } catch (error) {
          return captureError(error)
        } finally {
          try {
            if (options.verifyAffinity) await options.verifyAffinity(capturing ? 'after-capture' : undefined, run)
          } finally { await context?.close() }
        }
      }
      const navigate = (run: number) => capture<StartupAttempt>(run, evidence => ({
        ...evidence, ...scoreStartupNavigation(evidence, config.fault, profile, config.arm, config.target, config.faultMode),
      }), error => ({ run, captureError: String(error), validityFailures: ['capture_failed'] }))
      return { key: `${path.label}|${profile}|warm`, navigate, smoke: () => capture(1, evidence => evidence, error => { throw error }),
        summarize: (runs: StartupAttempt[]) => summarizeStartupCell(path.label, path.path, profile, runs) }
    })
  })

  function envelope(rawCells: Record<string, StartupAttempt[]>) {
    return {
      scenario: 'startup-fault', startupFaultRevision: config.mode ? STARTUP_FAULT_REVISION : 4,
      startupFault: config.fault,
      ...(config.mode ? { faultMode: config.faultMode, faultLabel: faultLabel(config.faultMode, config.target === 'timeline') } : {}), arm: config.arm, target: config.target, mode: config.mode,
      label: config.mode === '--rehearsal' ? STARTUP_REHEARSAL_LABEL : undefined,
      summaries: cells.map((cell) => cell.summarize(rawCells[cell.key])), rawCells,
    }
  }
  return { cells, envelope }
}
