import { WASM_INIT_MARK } from './first-paint-startup-init.ts'
import type { AssetTiming } from './first-paint-startup-treatment.ts'

export const STARTUP_REACH_CAP_MS = 20_000
export const SCREEN_SAMPLE_MS = 50
export type ObservedAsset = AssetTiming & { responseEndMs: number }

export type ScreenState = 'blank' | 'loading' | 'channel-list' | 'timeline' | 'error' | 'signed-out'

export type ScreenSample = {
  timeOrigin: number
  atMs: number
  state: ScreenState
  timelineVisibleMs: number | null
}

export function classifyStartupScreen(doc: Document, timelineVisible: boolean): ScreenState {
  function visible(selector: string, requireText = false) {
    const view = doc.defaultView
    if (!view) return false
    return Array.from(doc.querySelectorAll(selector)).some((element) => {
      if (requireText && !element.textContent?.trim()) return false
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false
      const rect = element.getBoundingClientRect()
      return rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
        rect.left < view.innerWidth && rect.top < view.innerHeight
    })
  }

  if (visible('[role="alert"], .ui-status-banner--danger .ui-status-banner__message', true)) return 'error'
  if (visible('.auth-shell form.auth-form input[autocomplete="current-password"]')) return 'signed-out'
  if (timelineVisible) return 'timeline'
  if (visible('.section-channel-list, .channel-list')) return 'channel-list'
  if (visible('.app-fallback, .auth-shell .ui-skeleton')) return 'loading'
  return 'blank'
}

export function startupScreenScript() {
  return `(${installStartupScreen.toString()})(${classifyStartupScreen.toString()}, ${SCREEN_SAMPLE_MS}, ${STARTUP_REACH_CAP_MS}, ${JSON.stringify(WASM_INIT_MARK)})`
}

function installStartupScreen(
  classify: typeof classifyStartupScreen,
  intervalMs: number,
  capMs: number,
  wasmInitMark: string,
) {
  if (window !== window.top) return
  const scope = window as unknown as {
    __fp345?: { timelineVisibleMs: number | null }
    __fpStartupSample: (sample: ScreenSample) => Promise<void>
    __fpStartupWasmInit: (ms: number) => Promise<void>
    __fpStartupFcp: (ms: number) => Promise<void>
    __fpStartupAssets: (assets: ObservedAsset[]) => Promise<void>
  }
  let previous: ScreenState | undefined
  const timer = setInterval(sample, intervalMs)
  window.addEventListener('first-paint-startup-timeline', sample, { once: true })
  sample()

  function sample() {
    const atMs = performance.now()
    const visible = scope.__fp345?.timelineVisibleMs ?? null
    const timelineVisibleMs = visible !== null && visible <= capMs ? visible : null
    const state = classify(document, timelineVisibleMs !== null)
    if (state !== previous || timelineVisibleMs !== null || atMs >= capMs) {
      previous = state
      void scope.__fpStartupSample({ timeOrigin: performance.timeOrigin, atMs, state, timelineVisibleMs }).catch(() => {})
    }
    if (timelineVisibleMs !== null || atMs >= capMs) clearInterval(timer)
  }

  // Send evidence as resources complete so a stalled page can still be scored at the cap.
  new PerformanceObserver((list) => {
    const assets = (list.getEntries() as PerformanceResourceTiming[]).flatMap((entry) => {
      const url = new URL(entry.name)
      if (url.origin !== location.origin || !url.pathname.startsWith('/assets/')) return []
      return [{ path: url.pathname, transferSize: entry.transferSize, decodedBodySize: entry.decodedBodySize,
        responseEndMs: entry.responseEnd }]
    })
    if (assets.length) void scope.__fpStartupAssets(assets).catch(() => {})
  }).observe({ type: 'resource', buffered: true })

  new PerformanceObserver((list, observer) => {
    const entry = list.getEntriesByName(wasmInitMark)[0]
    if (!entry) return
    void scope.__fpStartupWasmInit(entry.startTime).catch(() => {})
    observer.disconnect()
  }).observe({ type: 'mark', buffered: true })

  new PerformanceObserver((list, observer) => {
    const entry = list.getEntriesByName('first-contentful-paint')[0]
    if (!entry) return
    void scope.__fpStartupFcp(entry.startTime).catch(() => {})
    observer.disconnect()
  }).observe({ type: 'paint', buffered: true })
}

export function screenSequence(samples: Pick<ScreenSample, 'atMs' | 'state'>[], endMs: number) {
  let current: { state: ScreenState; startMs: number; durationMs: number } = { state: 'blank', startMs: 0, durationMs: 0 }
  const runs = [current]
  for (const { atMs, state } of samples) {
    if (atMs > endMs || current.state === state) continue
    current.durationMs = atMs - current.startMs
    current = { state, startMs: atMs, durationMs: 0 }
    runs.push(current)
  }
  current.durationMs = endMs - current.startMs
  return runs
}
