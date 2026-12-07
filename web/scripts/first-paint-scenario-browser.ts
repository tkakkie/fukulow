import type { CDPSession, Page } from '@playwright/test'
import type { ScenarioNetworkProfile } from './first-paint-scenarios-summary.ts'

export async function applyRttProfile(cdp: CDPSession, network: ScenarioNetworkProfile): Promise<void> {
  if (network.cdp === null) return
  await cdp.send('Network.emulateNetworkConditions', {
    offline: network.cdp.offline,
    latency: network.cdp.latency,
    downloadThroughput: network.cdp.downloadThroughput,
    uploadThroughput: network.cdp.uploadThroughput,
  })
}

export async function waitForStartTimeline(page: Page, timeoutMs: number): Promise<void> {
  await page.waitForFunction(
    () => {
      const s = (
        window as unknown as {
          __fp345?: { timelineVisibleMs: number | null; timelinePaintedMs: number | null }
        }
      ).__fp345
      return Boolean(s && s.timelineVisibleMs !== null && s.timelinePaintedMs !== null)
    },
    undefined,
    { timeout: timeoutMs },
  )
}
