import { mkdir } from 'node:fs/promises'
import type { Browser, BrowserContext, Page } from '@playwright/test'
import type { NetworkProfile } from './first-paint.ts'
import { captureStartupNavigation, type StartupArm } from './first-paint-startup-capture.ts'
import { installStartupFault, parseStartupFault, restoreRoutedPageCache, type StartupFault } from './first-paint-startup-fault.ts'
import { summarizeOptionalNumbers } from './first-paint-summary.ts'

export const STARTUP_PATHS = ['/', '/o/:org/c/:channel'] as const
export const STARTUP_PROFILES = ['unthrottled', 'throttled'] as const

type Path = { label: typeof STARTUP_PATHS[number]; path: string }
type StartupRun = Awaited<ReturnType<typeof captureStartupNavigation>>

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
  return { fault, path, profile, arm: arm as StartupArm | undefined }
}

function validateTreatment(run: StartupRun, fault: StartupFault, arm: StartupArm | undefined) {
  const failures: string[] = []
  const startupCount = run.requests.filter((request) => request.read === 'startup').length
  const [injection] = run.injections
  if (fault.kind === 'none') {
    if (run.injections.length) failures.push('unexpected_injection')
    if (arm === 'B' && startupCount !== 0) failures.push('unexpected_startup')
    if (arm === 'A' && startupCount === 0) failures.push('startup_missing')
  } else {
    const expectedOutcome = fault.kind === 'hang' ? 'released' : 'applied'
    if (run.injections.length !== 1 || injection.outcome !== expectedOutcome) failures.push('fault_not_applied')
    if (fault.kind !== 'delay' && !run.requests.some((request) => request.read === 'channels' || request.read === 'timeline')) {
      failures.push('fallback_missing')
    }
  }
  if (run.unrelatedNetworkFailures.length) failures.push('unrelated_network_failure')
  if (run.navigationError) failures.push('navigation_error')
  if (!['.js', '.wasm'].every((extension) => run.assets.some((asset) => asset.cached && asset.path.endsWith(extension)))) {
    failures.push('warm_asset_cache_unconfirmed')
  }
  if (run.screenshots.some((shot) => !shot.file)) failures.push('screenshot_failed')
  return failures
}

export async function collectStartupFaultCells(options: {
  config: NonNullable<ReturnType<typeof startupCaptureConfig>>
  paths: Path[]
  profiles: NetworkProfile[]
  browser: Browser
  contextOptions: Parameters<Browser['newContext']>[0]
  baseUrl: string
  output: string
  runsPerCell: number
  prime: (context: BrowserContext, path: string, network: NetworkProfile) => Promise<unknown>
  preparePage: (page: Page, network: NetworkProfile) => Promise<Parameters<typeof captureStartupNavigation>[0]['cdp']>
}) {
  const { config, profiles, paths } = options
  const screenshotDir = 'startup-screenshots'
  await mkdir(`${options.output}/${screenshotDir}`, { recursive: true })
  const rawCells: Record<string, Array<StartupRun & { validityFailures: string[] }>> = {}
  const summaries = []
  for (const network of profiles) {
    if (config.profile && config.profile !== network.label) continue
    for (const path of paths) {
      if (config.path && config.path !== path.label) continue
      const key = `${path.label}|${network.label}|warm`
      console.log(`Measuring startup fault for ${key} (${options.runsPerCell} warm runs)...`)
      const runs: typeof rawCells[string] = []
      rawCells[key] = runs
      for (let run = 1; run <= options.runsPerCell; run++) {
        const context = await options.browser.newContext(options.contextOptions)
        try {
          await options.prime(context, path.path, network)
          const fault = await installStartupFault(context, config.fault)
          const page = await context.newPage()
          if (config.fault.kind !== 'none') await restoreRoutedPageCache(page)
          const cdp = await options.preparePage(page, network)
          const evidence = await captureStartupNavigation({
            page, cdp, url: `${options.baseUrl}${path.path}`, run, output: options.output, fault,
            screenshotPrefix: `${screenshotDir}/${path.label === '/' ? 'root' : 'channel'}-${network.label}-${run}`,
          })
          runs.push({ ...evidence, validityFailures: validateTreatment(evidence, config.fault, config.arm) })
        } finally {
          await context.close()
        }
      }
      summaries.push({
        pathLabel: path.label, path: path.path, network: network.label, cache: 'warm', runs: runs.length,
        validRuns: runs.filter((run) => run.validityFailures.length === 0).length,
        reachedRuns: runs.filter((run) => run.reachedTimeline).length,
        fcpMs: summarizeOptionalNumbers(runs.map((run) => run.fcpMs)),
        timelineVisibleMs: summarizeOptionalNumbers(runs.map((run) => run.timelineVisibleMs)),
      })
    }
  }
  return { startupFault: config.fault, ...(config.arm ? { arm: config.arm } : {}), summaries, rawCells }
}
