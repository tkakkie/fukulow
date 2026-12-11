import { randomUUID } from 'node:crypto'
import { chromium, request, type BrowserContext } from '@playwright/test'
import { cpuList } from '../../load/harness-core/cpusets.ts'
import { sets796 } from '../../load/harness-core/frequency-layout.ts'
import { checkPlacement } from '../../load/revocation-holds-placement.ts'
import { channels, member, org, resetFixture } from '../../load/first-paint-1487/fixture.ts'
import { configurePageNetwork } from './first-paint.ts'
import { installFirstPaintProbe } from './first-paint-probe.ts'
import { seedFirstPaint } from './first-paint-stack.ts'
import { primeStartupCache } from './first-paint-startup-cells.ts'
import { captureStartupNavigation } from './first-paint-startup-capture.ts'
import { startStartupProxy } from './first-paint-startup-fault.ts'
import type { Condition1487 } from './first-paint-1487-fault.ts'

export async function prepare1487Browser(options: {
  upstream: URL; root: string; sql: (sql: string) => string; token: string
}) {
  const { upstream, root, sql, token } = options
  const password = randomUUID()
  const api = await request.newContext({ baseURL: upstream.href, ignoreHTTPSErrors: true, timeout: 5_000 })
  try {
    await seedFirstPaint(api, root, sql, password, token)
    sql(`UPDATE accounts SET password_hash = (SELECT password_hash FROM accounts WHERE email = 'seed@example.invalid')
         WHERE email = '${member}';`)
    if ((await api.post('/api/v1/session', { data: { email: member, password } })).status() !== 200) {
      throw new Error('Seed Member sign-in failed')
    }
    const reset = () => resetFixture(sql, async path => {
      const response = await api.get(path)
      if (!response.ok()) throw new Error(`Fixture GET ${path} returned ${response.status()}`)
      return response.json()
    })
    await reset()
    const storageState = await api.storageState()
    const proxy = await startStartupProxy(upstream, { kind: 'none' })
    try {
      const browser = await chromium.launch({
        headless: true, args: [`--ignore-certificate-errors-spki-list=${proxy.spkiHash}`, '--disable-quic'],
      })
      try {
        const cdp = process.platform === 'linux' ? await browser.newBrowserCDPSession() : undefined
        const placement = async () => {
          if (!cdp) return []
          const { processInfo } = await cdp.send('SystemInfo.getProcessInfo')
          if (!processInfo.some(({ type }) => type === 'browser')) throw new Error('Chromium browser PID missing')
          return processInfo.flatMap(({ type, id }) => {
            try {
              const result = checkPlacement('client', id)
              if (cpuList(result.cpuset) !== cpuList(sets796.client)) throw new Error('Chromium cpuset differs from #796')
              return [{ type, ...result }]
            }
            catch (error) {
              // Chromium may retire a renderer between the CDP reply and the proc read.
              if (type !== 'browser' && (error as NodeJS.ErrnoException).code === 'ENOENT') return []
              throw error
            }
          })
        }
        await placement()
        return {
          origin: proxy.origin, upstream: upstream.origin, chromium: browser.version(),
          context: () => browser.newContext({ viewport: { width: 1280, height: 800 }, storageState }),
          placement, reset, proxy, close: () => browser.close().finally(() => proxy.close()).finally(() => api.dispose()),
        }
      } catch (error) {
        await browser.close()
        throw error
      }
    } catch (error) {
      await proxy.close()
      throw error
    }
  } catch (error) {
    await api.dispose()
    throw error
  }
}

type Worker = Awaited<ReturnType<typeof prepare1487Browser>>
type Channel = typeof channels[number]
const network = { label: 'unthrottled', rttMs: null, cdp: null } as const
export const route1487 = (arm: Worker, channel: Channel) => `${arm.origin}/o/${org}/c/${channel.id}`

export async function prime1487(context: BrowserContext, url: string) {
  let ready = false
  await primeStartupCache(context, url, page => configurePageNetwork(context, page, 'cold', network),
    async outcome => { ready = outcome === 'ready' })
  if (!ready) throw new Error('Cache prime did not load JS, CSS and Wasm')
}

export async function capture1487(arm: Worker, context: BrowserContext, channel: Channel, condition: Condition1487,
  output: string, run: number, signal: AbortSignal, verifyBrowser: () => Promise<void>) {
  const page = await context.newPage()
  await page.addInitScript(installFirstPaintProbe, { expectedOrg: org, expectedChannel: channel.id, notifyStartupTimeline: true })
  const cdp = await configurePageNetwork(context, page, 'warm', network)
  return captureStartupNavigation({
    page, cdp, proxy: { beginNavigation: () => arm.proxy.beginNavigation(condition) },
    url: route1487(arm, channel), output, run, screenshotPrefix: '', observationArm: 'A″',
    appliedProfile: null, position1487: { ...channel, condition }, signal1487: signal, verifyBrowser1487: verifyBrowser,
  })
}
