import type { CDPSession } from '@playwright/test'
import type { NetworkGet, PageCapture, RunCapture } from '../../load/first-paint-1343-capture.ts'

export function recordPrefetchNetwork(cdp: CDPSession, entryUrl: string) {
  const { origin, href: initialUrl } = new URL(entryUrl)
  const gets: { wallTime: number; get: NetworkGet }[] = []
  cdp.on('Network.requestWillBeSent', event => {
    if (event.request.method !== 'GET' || !/^https?:/.test(event.request.url)) return
    const url = new URL(event.request.url)
    const source = event.type ?? 'Unknown'
    const asset = (url.origin === origin && (
      /^(Script|Stylesheet|Font|Image)$/.test(source) && url.pathname.startsWith('/assets/') ||
      /^(Image|Other)$/.test(source) && /^\/(favicon\.svg|favicon-32\.png|apple-touch-icon\.png|logo-mono\.svg)$/.test(url.pathname)
    ))
    gets.push({ wallTime: event.wallTime, get: {
      id: event.requestId, url: url.href, source, redirected: Boolean(event.redirectResponse),
      reason: source === 'Document' && url.href === initialUrl ? 'navigation' : asset ? 'asset' : null,
    } })
  })
  return (capture: PageCapture): RunCapture => ({
    ...capture, initialUrl, networkGets: gets.filter(row => row.wallTime * 1000 <= capture.wallEndMs).map(row => row.get),
  })
}
