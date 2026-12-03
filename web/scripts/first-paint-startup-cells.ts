import { summarizeWasmInit } from './first-paint-startup-init.ts'
import { mkdir } from 'node:fs/promises'
import { errors, type Browser, type BrowserContext, type Page } from '@playwright/test'
import type { NetworkProfile } from './first-paint.ts'
import { captureStartupNavigation, type StartupArm } from './first-paint-startup-capture.ts'
import { parseStartupFault, type startStartupProxy } from './first-paint-startup-fault.ts'
import {
  STARTUP_PATHS, STARTUP_PROFILES,
  type StartupProfile,
} from './first-paint-startup-treatment.ts'
import { scoreStartupNavigation } from './first-paint-startup-outcome.ts'
import { cappedStartupTimes } from './first-paint-startup-stats.ts'

type Path = { label: typeof STARTUP_PATHS[number]; path: string }
type StartupRun = Awaited<ReturnType<typeof captureStartupNavigation>>
export type StartupAttempt = (StartupRun & ReturnType<typeof scoreStartupNavigation>) |
  { run: number; captureError: string; validityFailures: ['capture_failed'] }
export const SCORED_NAVIGATIONS = 5
export const STARTUP_WARMUPS = 12
export const MAX_NAVIGATION_REPLACEMENTS = 5
export const STARTUP_FAULT_REVISION = 4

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
  if (arm !== undefined && arm !== 'A' && arm !== 'B') throw new Error('FIRST_PAINT_STARTUP_ARM must be A or B')
  if (arm === 'B' && fault.kind !== 'none') throw new Error('Startup Arm B requires FIRST_PAINT_STARTUP_FAULT=none')
  return { fault, path, profile, arm: (arm ?? 'A') as StartupArm }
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

export async function primeStartupCache(context: BrowserContext, url: string, preparePage: (page: Page) => Promise<unknown>) {
  const page = await context.newPage()
  try {
    await preparePage(page)
    const response = await page.goto(url, { waitUntil: 'load', timeout: 20_000 }).catch((error) => {
      if (error instanceof errors.TimeoutError) return null
      throw error
    })
    // Score the next navigation even if the product failed to boot during priming.
    if (!response?.ok()) return
    await page.waitForFunction(() => {
      const paths = performance.getEntriesByType('resource').map(({ name }) => new URL(name).pathname)
      return ['.js', '.css', '.wasm'].every((suffix) => paths.some((path) => path.startsWith('/assets/') && path.endsWith(suffix)))
    }, undefined, { timeout: 5_000 }).catch((error) => {
      if (!(error instanceof errors.TimeoutError)) throw error
    })
  } finally {
    await page.close()
  }
}

export async function collectStartupFaultCells(options: {
  config: NonNullable<ReturnType<typeof startupCaptureConfig>>
  paths: Path[]
  profiles: NetworkProfile[]
  browser: Browser
  contextOptions: Parameters<Browser['newContext']>[0]
  proxy: Awaited<ReturnType<typeof startStartupProxy>>
  output: string
  runsPerCell: number
  prime: (context: BrowserContext, path: string, network: NetworkProfile) => Promise<unknown>
  preparePage: (page: Page, network: NetworkProfile) => Promise<Parameters<typeof captureStartupNavigation>[0]['cdp']>
}) {
  const { config, profiles, paths, proxy } = options
  const screenshotDir = 'startup-screenshots'
  await mkdir(`${options.output}/${screenshotDir}`, { recursive: true })
  const rawCells: Record<string, StartupAttempt[]> = {}
  const summaries: Array<ReturnType<typeof summarizeStartupCell>> = []
  for (const network of profiles) {
    const profile = STARTUP_PROFILES.find((value) => value === network.label)
    if (!profile || (config.profile && config.profile !== profile)) continue
    for (const path of paths) {
      if (config.path && config.path !== path.label) continue
      const key = `${path.label}|${profile}|warm`
      console.log(`Measuring startup fault for ${key} (${options.runsPerCell} valid warm runs)...`)
      const runs = await replaceStartupNavigations(options.runsPerCell, async (run) => {
        let context: BrowserContext | undefined
        try {
          context = await options.browser.newContext(options.contextOptions)
          await options.prime(context, path.path, network)
          const page = await context.newPage()
          const cdp = await options.preparePage(page, network)
          const evidence = await captureStartupNavigation({
            page, cdp, url: `${proxy.origin}${path.path}`, run, output: options.output, proxy, appliedProfile: network.cdp,
            screenshotPrefix: `${screenshotDir}/${path.label === '/' ? 'root' : 'channel'}-${profile}-${run}`,
          })
          return { ...evidence, ...scoreStartupNavigation(evidence, config.fault, profile, config.arm) }
        } catch (error) {
          return { run, captureError: String(error), validityFailures: ['capture_failed'] }
        } finally {
          await context?.close()
        }
      })
      rawCells[key] = runs
      summaries.push(summarizeStartupCell(path.label, path.path, profile, runs))
    }
  }
  return {
    scenario: 'startup-fault', startupFaultRevision: STARTUP_FAULT_REVISION,
    startupFault: config.fault, arm: config.arm, summaries, rawCells,
  }
}
