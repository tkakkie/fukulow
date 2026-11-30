import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
import { MiniDocument, MiniElement } from '../src/svelte-dom-test-helpers.ts'
import * as firstPaintModule from './first-paint.ts'
import {
  AUTHOR_LOOKUP_API_PATH,
  DIRECTORY_API_PATH,
  collectRunMetrics,
  computeNameUpdateLayoutShift,
  extractRunMetricsInPage,
  findDiagnosticStarts,
  installFirstPaintProbe,
  parseNetworkProfiles,
  resolveArmSourceSha,
  summarizeCell,
  waitForPageMilestones,
  type MilestoneProbe,
  type RunMetrics,
} from './first-paint.ts'
import { summarizeReportChannelReads } from './read-reasons.ts'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')

describe('first-paint CLI option validation', () => {
  const setupReached = 'First-paint setup reached'
  // Stop at the first setup operation after validation, before any measurement side effects.
  const stopAtSetup = `
    import fs from 'node:fs'
    import { syncBuiltinESMExports } from 'node:module'
    const mkdirSync = fs.mkdirSync
    fs.mkdirSync = (path, ...args) => {
      if (path === process.env.FIRST_PAINT_OUT) {
        console.log(${JSON.stringify(setupReached)})
        process.exit(0)
      }
      return mkdirSync(path, ...args)
    }
    syncBuiltinESMExports()
  `
  const run = (options: NodeJS.ProcessEnv) => spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(stopAtSetup)}`, resolve(root, 'web/scripts/first-paint.ts'),
  ], {
    encoding: 'utf8',
    timeout: 5_000,
    env: {
      ...process.env,
      FIRST_PAINT_OUT: resolve(root, 'first-paint-test-output'),
      FIRST_PAINT_SCENARIO: 'load',
      FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP: '0',
      FIRST_PAINT_INTENT_DELAY_MS: undefined,
      FIRST_PAINT_INTENT_CANCEL: undefined,
      ...options,
    },
  })

  it.each([
    {
      label: 'author lookup on topic-first-open',
      options: { FIRST_PAINT_SCENARIO: 'topic-first-open', FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP: '1' },
      error: 'FIRST_PAINT_REQUIRE_AUTHOR_LOOKUP cannot be enabled for topic-first-open',
    },
    {
      label: 'intent delay on load',
      options: { FIRST_PAINT_INTENT_DELAY_MS: '125' },
      error: 'FIRST_PAINT_INTENT_DELAY_MS requires channel-first-visit or topic-first-open',
    },
    {
      label: 'intent cancellation on load',
      options: { FIRST_PAINT_INTENT_CANCEL: 'leave' },
      error: 'FIRST_PAINT_INTENT_CANCEL requires channel-first-visit or topic-first-open',
    },
  ])('rejects $label', ({ options, error }) => {
    const result = run(options)
    expect(result.status).toBe(1)
    expect(result.stderr).toContain(`Error: ${error}`)
    expect(result.stdout).not.toContain(setupReached)
  })

  it('accepts topic-first-open with author lookup disabled, intent delay and cancellation', () => {
    const result = run({
      FIRST_PAINT_SCENARIO: 'topic-first-open',
      FIRST_PAINT_INTENT_DELAY_MS: '125',
      FIRST_PAINT_INTENT_CANCEL: 'leave',
    })
    expect(result.status, result.stderr).toBe(0)
    expect(result.stdout).toContain(setupReached)
  })
})

function withProbeGlobals<T>(fn: (ctx: {
  doc: MiniDocument
  win: Record<string, unknown>
  triggerMutation: () => void
  mutationOptions: MutationObserverInit[]
}) => T): T {
  const doc = new MiniDocument()
  const mutationCallbacks: Array<() => void> = []
  const mutationOptions: MutationObserverInit[] = []
  class FakeMutationObserver {
    private cb: () => void
    constructor(cb: () => void) { this.cb = cb }
    observe(_target: unknown, opts: MutationObserverInit) {
      mutationCallbacks.push(this.cb)
      mutationOptions.push(opts)
    }
    disconnect() {}
  }
  class FakePerformanceObserver {
    observe() {}
    disconnect() {}
  }
  class FakeWebSocket {
    addEventListener() {}
    send() {}
  }
  const win: Record<string, unknown> = {
    location: { origin: 'https://localhost' },
    fetch: vi.fn(async () => new Response('{}', { status: 200 })),
    WebSocket: FakeWebSocket,
    getComputedStyle: (el: MiniElement) => ({
      display: 'block',
      visibility: el.closest('.timeline-scroll--positioning, .topic-view__scroll--positioning') ? 'hidden' : 'visible',
    }),
  }
  const g = globalThis as Record<string, unknown>
  const saved = {
    window: g.window,
    document: g.document,
    MutationObserver: g.MutationObserver,
    PerformanceObserver: g.PerformanceObserver,
    requestAnimationFrame: g.requestAnimationFrame,
  }
  g.window = win
  g.document = doc
  g.MutationObserver = FakeMutationObserver
  g.PerformanceObserver = FakePerformanceObserver
  g.requestAnimationFrame = (cb: () => void) => { cb(); return 1 }
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete g[k]
      else g[k] = v
    }
  }
  try {
    const result = fn({
      doc,
      win,
      triggerMutation: () => { for (const cb of mutationCallbacks) cb() },
      mutationOptions,
    })
    if (result instanceof Promise) {
      return result.finally(restore) as T
    }
    restore()
    return result
  } catch (err) {
    restore()
    throw err
  }
}

describe('first-paint measurement diagnostics (#954 R1)', () => {
  it('matches the real POST /message-authors request so authorLookupStartMs is recorded', () => {
    const openapi = JSON.parse(readFileSync(resolve(root, 'openapi.json'), 'utf8')) as {
      paths: Record<string, Record<string, unknown>>
    }
    expect(openapi.paths[AUTHOR_LOOKUP_API_PATH]?.post).toBeDefined()
    expect(openapi.paths[DIRECTORY_API_PATH]?.get).toBeDefined()

    const apiSource = readFileSync(resolve(root, 'web/src/api.ts'), 'utf8')
    expect(apiSource).toContain('/message-authors')

    const starts = findDiagnosticStarts([
      { method: 'GET', path: '/api/v1/orgs/{org}/channels/{channel}/timeline', start: 120 },
      { method: 'POST', path: '/api/v1/orgs/{org}/message-authors', start: 185.5 },
      { method: 'GET', path: '/api/v1/orgs/{org}/members', start: 260.25 },
    ])
    expect(starts).toEqual({
      directoryStartMs: 260.25,
      authorLookupStartMs: 185.5,
    })
  })

  it('browser probe ignores rows hidden under positioning Skeleton/inert/aria-busy and records firstNamedRowMs when any visible row is named', () => {
    withProbeGlobals(({ doc, win, triggerMutation, mutationOptions }) => {
      installFirstPaintProbe({ expectedOrg: 'org-1', expectedChannel: 'ch-1' })
      const probe = win.__fp345 as MilestoneProbe & { appMountMs: number | null }

      // Probe observes attribute changes so clearing inert/aria-busy/positioning class is detected without childList changes.
      expect(mutationOptions[0]?.attributes).toBe(true)

      const app = doc.createElement('div')
      app.setAttribute('id', 'app')
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll timeline-scroll--positioning')
      scroll.setAttribute('aria-busy', 'true')
      scroll.inert = true
      const list = doc.createElement('div')
      list.setAttribute('class', 'timeline-list')

      const addRow = (senderLabel: string) => {
        const item = doc.createElement('div')
        item.setAttribute('class', 'timeline-list__item')
        const sender = doc.createElement('span')
        sender.setAttribute('class', 'ui-message-row__sender')
        sender.textContent = senderLabel
        item.appendChild(sender)
        list.appendChild(item)
      }
      // One resolved sender and one unresolved placeholder row.
      addRow('アリス')
      addRow('メンバー')

      scroll.appendChild(list)
      app.appendChild(scroll)
      doc.body.appendChild(app)

      // While rows are behind the positioning Skeleton (inert + aria-busy + visibility: hidden),
      // neither timelineVisibleMs nor firstNamedRowMs may be recorded.
      triggerMutation()
      expect(probe.appMountMs).not.toBeNull()
      expect(probe.timelineVisibleMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      // Even if only inert/aria-busy remain (without positioning class), rows are still not interactive/visible.
      scroll.setAttribute('class', 'timeline-scroll')
      triggerMutation()
      expect(probe.timelineVisibleMs).toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      // Once positioning ends, the visible timeline and first named row (despite the sibling メンバー row) are recorded.
      scroll.inert = false
      scroll.removeAttribute('aria-busy')
      triggerMutation()
      expect(probe.timelineVisibleMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
      expect(probe.firstNamedRowMs).not.toBeNull()
    })
  })

  it('never gates FCP/Timeline on diagnostic timeouts or stalled deferred directory response bodies', async () => {
    // Primary FCP/Timeline wait succeeds even when firstNamedRowMs is null and directory has not started.
    const probe: MilestoneProbe = {
      timelineVisibleMs: 310,
      timelinePaintedMs: 325,
      wsSubscribedMs: 210,
      fcpMs: 140,
      firstNamedRowMs: null,
      apiCalls: [],
    }
    const prevWindow = (globalThis as { window?: unknown }).window
    ;(globalThis as { window?: unknown }).window = { __fp345: probe }
    const calls: Array<{ satisfied: boolean }> = []
    const fakePage = {
      waitForFunction: vi.fn(async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        const satisfied = Boolean(fn(arg))
        calls.push({ satisfied })
        if (!satisfied) throw new Error('Timeout 5000ms exceeded')
        return undefined as never
      }),
    }
    try {
      await expect(waitForPageMilestones(fakePage, { primaryTimeoutMs: 1000, diagnosticTimeoutMs: 50 })).resolves.toBeGreaterThanOrEqual(0)
      expect(calls).toEqual([{ satisfied: true }, { satisfied: false }])
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }

    // A stalled deferred GET /members response body must not hang page.evaluate or drop the valid FCP/Timeline sample.
    const stalledDone = new Promise<void>(() => {})
    const fullProbe = {
      appMountMs: 150,
      fcpMs: 140,
      timelineVisibleMs: 310,
      timelinePaintedMs: 325,
      firstNamedRowMs: 315,
      wsConnectStartMs: 160,
      wsOpenMs: 180,
      wsSubscribeSentMs: 185,
      wsSubscribedMs: 210,
      apiCalls: [
        {
          seq: 1,
          method: 'GET',
          path: '/api/v1/orgs/{org}/channels/{channel}/timeline',
          label: 'GET /api/v1/orgs/{org}/channels/{channel}/timeline',
          start: 190,
          headersEnd: 240,
          end: 250,
          status: 200,
          latestEndedBefore: null,
          done: Promise.resolve(),
        },
        {
          seq: 2,
          method: 'GET',
          path: DIRECTORY_API_PATH,
          label: `GET ${DIRECTORY_API_PATH}`,
          start: 330,
          headersEnd: 330,
          end: null,
          status: 0,
          latestEndedBefore: 'GET /api/v1/orgs/{org}/channels/{channel}/timeline',
          done: stalledDone,
        },
      ],
    }
    ;(globalThis as { window?: unknown }).window = {
      __fp345: fullProbe,
      location: { origin: 'https://localhost' },
    }
    const stalledPage = {
      waitForFunction: vi.fn(async (fn: (arg?: unknown) => unknown, arg?: unknown) => {
        if (!fn(arg)) throw new Error('Timeout')
        return undefined as never
      }),
      evaluate: vi.fn(async (fn: typeof extractRunMetricsInPage, arg: Parameters<typeof extractRunMetricsInPage>[0]) => {
        return await fn(arg)
      }),
    }
    try {
      const startedAt = Date.now()
      const metrics = await collectRunMetrics(stalledPage as never, {
        runNumber: 1,
        expectedOrg: 'org-1',
        expectedChannel: 'ch-1',
        primaryTimeoutMs: 1000,
        diagnosticTimeoutMs: 40,
      })
      const elapsedMs = Date.now() - startedAt
      expect(elapsedMs).toBeLessThan(1000)
      expect(metrics.fcpMs).toBe(140)
      expect(metrics.timelineVisibleMs).toBe(310)
      expect(metrics.timelinePaintedMs).toBe(325)
      expect(metrics.firstNamedRowMs).toBe(315)
      expect(metrics.directoryStartMs).toBe(330)
      const dirCall = metrics.apiCalls.find((c) => c.path === DIRECTORY_API_PATH)
      expect(dirCall?.completedBeforeTimeline).toBe(false)
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window
      else (globalThis as { window?: unknown }).window = prevWindow
    }

    // summarizeCell handles runs where firstNamedRowMs is null without throwing.
    const baseRun: RunMetrics = {
      run: 1,
      ttfbMs: 10,
      htmlEndMs: 20,
      htmlTransferBytes: 1000,
      fcpMs: 140,
      blankScreenMs: 140,
      jsEndMs: 100,
      cssEndMs: 80,
      wasmEndMs: 110,
      assetsEndMs: 110,
      assetsTransferBytes: 50000,
      appMountMs: 150,
      wsConnectStartMs: 160,
      wsOpenMs: 180,
      wsSubscribeSentMs: 185,
      wsSubscribedMs: 210,
      timelineVisibleMs: 310,
      timelinePaintedMs: 325,
      firstNamedRowMs: null,
      directoryStartMs: null,
      authorLookupStartMs: 190,
      apiCalls: [],
      channelReads: {
        valid: true,
        status: 'valid',
        invalidReasons: [],
        reads: [],
        countsByClass: { 'O5-only': 0, startup: 0, composite: 0, empty: 0, unknown: 0 },
        countedReads: 0,
      },
      timingChain: [],
    }
    const summary = summarizeCell('/', '/', 'throttled', 'cold', [baseRun])
    expect(summary.fcpMs.p50).toBe(140)
    expect(summary.timelineVisibleMs.p50).toBe(310)
    expect(summary.firstNamedRowMs).toBeNull()
    expect(summary.authorLookupStartMs?.p50).toBe(190)
  })

  it('records the measured image source revision for prebuilt arms and refuses falling back to checkout SHA', () => {
    const checkoutSha = 'checkout-sha-1111111'
    const imageSha = 'image-sha-2222222'
    const explicitSha = 'explicit-sha-3333333'

    // Prebuilt arm reads revision from the measured image label instead of checkout SHA.
    expect(
      resolveArmSourceSha({
        prebuiltImage: 'fukulow-954:baseline',
        explicitSourceSha: undefined,
        inspectImageRevision: () => imageSha,
        checkoutSha,
      }),
    ).toBe(imageSha)

    // Explicit FIRST_PAINT_SOURCE_SHA overrides both label and checkout SHA.
    expect(
      resolveArmSourceSha({
        prebuiltImage: 'fukulow-954:candidate',
        explicitSourceSha: explicitSha,
        inspectImageRevision: () => imageSha,
        checkoutSha,
      }),
    ).toBe(explicitSha)

    // Prebuilt arm with no label and no explicit SHA must fail rather than recording checkout SHA.
    expect(() =>
      resolveArmSourceSha({
        prebuiltImage: 'fukulow-954:baseline',
        explicitSourceSha: undefined,
        inspectImageRevision: () => '<no value>',
        checkoutSha,
      }),
    ).toThrow(/FIRST_PAINT_SOURCE_SHA/)
    expect(() =>
      resolveArmSourceSha({
        prebuiltImage: 'fukulow-954:baseline',
        explicitSourceSha: undefined,
        inspectImageRevision: () => null,
        checkoutSha,
      }),
    ).toThrow(/FIRST_PAINT_SOURCE_SHA/)

    // Non-prebuilt arm built from the current checkout records checkout SHA.
    expect(
      resolveArmSourceSha({
        prebuiltImage: undefined,
        explicitSourceSha: undefined,
        inspectImageRevision: () => null,
        checkoutSha,
      }),
    ).toBe(checkoutSha)
  })

  it('captures x-fukulow-read-id headers and pairs them one-to-one with fukulow:read:channels marks', async () => {
    performance.clearMarks('fukulow:read:channels')
    try {
      await withProbeGlobals(({ win }) => (async () => {
        installFirstPaintProbe({ expectedOrg: 'org-1', expectedChannel: 'ch-1' })
        const fetchFn = win.fetch as typeof fetch
        performance.mark('fukulow:read:channels', { detail: { id: 'ch-1', reasons: ['initial'] } })
        await fetchFn('/api/v1/orgs/org-1/channels', { headers: { 'x-fukulow-read-id': 'ch-1' } })
        performance.mark('fukulow:read:channels', { detail: { id: 'ch-2', reasons: ['periodic'] } })
        await fetchFn('/api/v1/orgs/org-1/channels?history_generation=g1', { headers: { 'x-fukulow-read-id': 'ch-2' } })
        // Archived channel list requests carry their own read id and mark and are classified too.
        performance.mark('fukulow:read:channels', { detail: { id: 'ch-3', reasons: ['reconcile'] } })
        await fetchFn('/api/v1/orgs/org-1/channels?archived=true', { headers: { 'x-fukulow-read-id': 'ch-3' } })

        const probe = win.__fp345 as Record<string, unknown>
        Object.assign(probe, {
          appMountMs: 100,
          fcpMs: 90,
          timelineVisibleMs: 200,
          timelinePaintedMs: 210,
          firstNamedRowMs: 220,
          wsConnectStartMs: 110,
          wsOpenMs: 120,
          wsSubscribeSentMs: 125,
          wsSubscribedMs: 140,
        })
        const page = {
          waitForFunction: vi.fn(async () => undefined as never),
          evaluate: vi.fn(async (fn: typeof extractRunMetricsInPage, arg: Parameters<typeof extractRunMetricsInPage>[0]) => {
            return await fn(arg)
          }),
        }
        const metrics = await collectRunMetrics(page as never, {
          runNumber: 1,
          expectedOrg: 'org-1',
          expectedChannel: 'ch-1',
          diagnosticTimeoutMs: 50,
        })
        expect(metrics.channelReads.valid).toBe(true)
        expect(metrics.channelReads.countsByClass).toEqual({
          'O5-only': 1,
          startup: 2,
          composite: 0,
          empty: 0,
          unknown: 0,
        })
        expect(metrics.channelReads.countedReads).toBe(2)
        expect(metrics.channelReads.reads).toEqual([
          { seq: 1, readId: 'ch-1', reasons: ['initial'], classification: 'startup', counted: true },
          { seq: 2, readId: 'ch-2', reasons: ['periodic'], classification: 'O5-only', counted: false },
          { seq: 3, readId: 'ch-3', reasons: ['reconcile'], classification: 'startup', counted: true },
        ])
      })())
    } finally {
      performance.clearMarks('fukulow:read:channels')
    }
  })

  it('captures requests and marks at the same cutoff so a labelled read issued during the settle wait never becomes an orphan mark', async () => {
    performance.clearMarks('fukulow:read:channels')
    try {
      await withProbeGlobals(({ win }) => (async () => {
        let releaseSlowMembers!: () => void
        const slowMembers = new Promise<Response>((resolve) => {
          releaseSlowMembers = () => resolve(new Response('{}', { status: 200 }))
        })
        win.fetch = vi.fn(async (input: RequestInfo | URL) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
          if (url.endsWith('/members')) return slowMembers
          return new Response('{}', { status: 200 })
        })
        installFirstPaintProbe({ expectedOrg: 'org-1', expectedChannel: 'ch-1' })
        const fetchFn = win.fetch as typeof fetch

        performance.mark('fukulow:read:channels', { detail: { id: 'ch-1', reasons: ['initial'] } })
        await fetchFn('/api/v1/orgs/org-1/channels', { headers: { 'x-fukulow-read-id': 'ch-1' } })
        // Start an in-flight /members request so extractRunMetricsInPage enters the settle wait.
        const membersPromise = fetchFn('/api/v1/orgs/org-1/members')

        const probe = win.__fp345 as Record<string, unknown>
        Object.assign(probe, {
          appMountMs: 100,
          fcpMs: 90,
          timelineVisibleMs: 200,
          timelinePaintedMs: 210,
          firstNamedRowMs: 220,
          wsConnectStartMs: 110,
          wsOpenMs: 120,
          wsSubscribeSentMs: 125,
          wsSubscribedMs: 140,
        })
        const page = {
          waitForFunction: vi.fn(async () => undefined as never),
          evaluate: vi.fn(async (fn: typeof extractRunMetricsInPage, arg: Parameters<typeof extractRunMetricsInPage>[0]) => {
            const pending = fn(arg)
            // Issue a labelled Channel list read during the settle wait, then let /members finish.
            await Promise.resolve()
            performance.mark('fukulow:read:channels', { detail: { id: 'ch-during-wait', reasons: ['periodic'] } })
            await fetchFn('/api/v1/orgs/org-1/channels', { headers: { 'x-fukulow-read-id': 'ch-during-wait' } })
            releaseSlowMembers()
            await membersPromise
            return await pending
          }),
        }
        const metrics = await collectRunMetrics(page as never, {
          runNumber: 1,
          expectedOrg: 'org-1',
          expectedChannel: 'ch-1',
          diagnosticTimeoutMs: 500,
        })
        expect(metrics.channelReads.valid).toBe(true)
        expect(metrics.channelReads.invalidReasons).toEqual([])
        expect(metrics.channelReads.reads).toEqual([
          { seq: 1, readId: 'ch-1', reasons: ['initial'], classification: 'startup', counted: true },
        ])
      })())
    } finally {
      performance.clearMarks('fukulow:read:channels')
    }
  })

  it('keeps invalid run timings in the cell summary unchanged, marks cell and report invalid, and reports a 3-counted-read invalid run', () => {
    const makeRun = (
      run: number,
      overrides: {
        fcpMs: number
        timelineVisibleMs: number
        channelReads: RunMetrics['channelReads']
      },
    ): RunMetrics => ({
      run,
      ttfbMs: 10,
      htmlEndMs: 20,
      htmlTransferBytes: 1000,
      fcpMs: overrides.fcpMs,
      blankScreenMs: overrides.fcpMs,
      jsEndMs: 100,
      cssEndMs: 80,
      wasmEndMs: 110,
      assetsEndMs: 110,
      assetsTransferBytes: 50000,
      appMountMs: 150,
      wsConnectStartMs: 160,
      wsOpenMs: 180,
      wsSubscribeSentMs: 185,
      wsSubscribedMs: 210,
      timelineVisibleMs: overrides.timelineVisibleMs,
      timelinePaintedMs: overrides.timelineVisibleMs + 15,
      firstNamedRowMs: overrides.timelineVisibleMs + 20,
      directoryStartMs: 330,
      authorLookupStartMs: 190,
      apiCalls: [],
      channelReads: overrides.channelReads,
      timingChain: [],
    })

    const validRun = makeRun(1, {
      fcpMs: 120,
      timelineVisibleMs: 280,
      channelReads: {
        valid: true,
        status: 'valid',
        invalidReasons: [],
        reads: [
          { seq: 1, readId: 'ch-1', reasons: ['initial'], classification: 'startup', counted: true },
          { seq: 2, readId: 'ch-2', reasons: ['reconcile'], classification: 'startup', counted: true },
        ],
        countsByClass: { 'O5-only': 0, startup: 2, composite: 0, empty: 0, unknown: 0 },
        countedReads: 2,
      },
    })
    const invalidRun = makeRun(2, {
      fcpMs: 420,
      timelineVisibleMs: 950,
      channelReads: {
        valid: false,
        status: 'invalid',
        invalidReasons: ['unmatched_request'],
        reads: [
          { seq: 1, readId: 'ch-3', reasons: ['initial'], classification: 'startup', counted: true },
          { seq: 2, readId: 'ch-4', reasons: ['reconcile'], classification: 'startup', counted: true },
          { seq: 3, readId: 'ch-5', reasons: null, classification: 'unknown', counted: true },
        ],
        countsByClass: { 'O5-only': 0, startup: 2, composite: 0, empty: 0, unknown: 1 },
        countedReads: 3,
      },
    })

    const validCell = summarizeCell('/', '/', 'unthrottled', 'cold', [validRun])
    const invalidCell = summarizeCell('/', '/', 'throttled', 'cold', [validRun, invalidRun])

    // (i) Invalid run's timings enter the cell summary unchanged.
    expect(invalidCell.runs).toBe(2)
    expect(invalidCell.fcpMs).toEqual({ p50: 120, p90: 420, p95: 420, max: 420 })
    expect(invalidCell.timelineVisibleMs).toEqual({ p50: 280, p90: 950, p95: 950, max: 950 })

    // (ii) Invalid run makes the cell and report invalid (never valid or inconclusive).
    expect(invalidCell.channelReads.valid).toBe(false)
    expect(invalidCell.channelReads.status).toBe('invalid')
    expect(invalidCell.channelReads.validRuns).toBe(1)
    expect(invalidCell.channelReads.invalidRuns).toBe(1)

    // (iii) The 3-counted-read invalid run remains visible in cell and report summaries.
    expect(invalidCell.channelReads.maxCountedReadsPerRun).toBe(3)
    expect(invalidCell.channelReads.countsByClass).toEqual({
      'O5-only': 0,
      startup: 4,
      composite: 0,
      empty: 0,
      unknown: 1,
    })
    expect(invalidCell.channelReads.invalidRunReasons).toEqual([
      { run: 2, reasons: ['unmatched_request'], countedReads: 3 },
    ])

    const reportReads = summarizeReportChannelReads([
      { cell: '/|unthrottled|cold', channelReads: validCell.channelReads },
      { cell: '/|throttled|cold', channelReads: invalidCell.channelReads },
    ])
    expect(reportReads.valid).toBe(false)
    expect(reportReads.status).toBe('invalid')
    expect(reportReads.validCells).toBe(1)
    expect(reportReads.invalidCells).toEqual([
      {
        cell: '/|throttled|cold',
        invalidRuns: 1,
        invalidRunReasons: [{ run: 2, reasons: ['unmatched_request'], countedReads: 3 }],
      },
    ])
  })

  it('measures each run once without re-measuring on invalid channel reads', async () => {
    // (iv) No rerun helper or inconclusive/rerunAttempted state exists in first-paint.ts.
    expect('measureRunWithInvalidityRerun' in firstPaintModule).toBe(false)
    const source = readFileSync(resolve(root, 'web/scripts/first-paint.ts'), 'utf8')
    expect(source).not.toContain('measureRunWithInvalidityRerun')
    expect(source).not.toContain('rerunAttempted')
    expect(source).not.toContain('inconclusive')

    // Behavioral check: collectRunMetrics evaluates the page exactly once even when reads are invalid.
    performance.clearMarks('fukulow:read:channels')
    try {
      await withProbeGlobals(({ win }) => (async () => {
        installFirstPaintProbe({ expectedOrg: 'org-1', expectedChannel: 'ch-1' })
        const fetchFn = win.fetch as typeof fetch
        performance.mark('fukulow:read:channels', { detail: { id: 'ch-1', reasons: ['initial'] } })
        await fetchFn('/api/v1/orgs/org-1/channels', { headers: { 'x-fukulow-read-id': 'ch-1' } })
        performance.mark('fukulow:read:channels', { detail: { id: 'ch-2', reasons: ['reconcile'] } })
        await fetchFn('/api/v1/orgs/org-1/channels', { headers: { 'x-fukulow-read-id': 'ch-2' } })
        // Third request has no matching mark -> invalid run with 3 counted reads.
        await fetchFn('/api/v1/orgs/org-1/channels', { headers: { 'x-fukulow-read-id': 'ch-unpaired' } })

        const probe = win.__fp345 as Record<string, unknown>
        Object.assign(probe, {
          appMountMs: 100,
          fcpMs: 90,
          timelineVisibleMs: 200,
          timelinePaintedMs: 210,
          firstNamedRowMs: 220,
          wsConnectStartMs: 110,
          wsOpenMs: 120,
          wsSubscribeSentMs: 125,
          wsSubscribedMs: 140,
        })
        const evaluate = vi.fn(async (fn: typeof extractRunMetricsInPage, arg: Parameters<typeof extractRunMetricsInPage>[0]) => {
          return await fn(arg)
        })
        const page = {
          waitForFunction: vi.fn(async () => undefined as never),
          evaluate,
        }
        const metrics = await collectRunMetrics(page as never, {
          runNumber: 1,
          expectedOrg: 'org-1',
          expectedChannel: 'ch-1',
          diagnosticTimeoutMs: 50,
        })
        expect(evaluate).toHaveBeenCalledTimes(1)
        expect(metrics.timelineVisibleMs).toBe(200)
        expect(metrics.channelReads.valid).toBe(false)
        expect(metrics.channelReads.status).toBe('invalid')
        expect(metrics.channelReads.invalidReasons).toEqual(['unmatched_request'])
        expect(metrics.channelReads.countedReads).toBe(3)
      })())
    } finally {
      performance.clearMarks('fukulow:read:channels')
    }
  })

  it('parses default network profiles unchanged and supports 0/80/250 ms RTT profiles via FIRST_PAINT_RTT_MS', () => {
    const defaults = parseNetworkProfiles(undefined)
    expect(defaults.map((p) => p.label)).toEqual(['unthrottled', 'throttled'])
    expect(defaults[0].cdp).toBeNull()
    expect(defaults[1].cdp?.latency).toBe(150)

    const rtts = parseNetworkProfiles('0, 80, 250, 80')
    expect(rtts).toEqual([
      { label: 'rtt-0ms', rttMs: 0, cdp: null },
      { label: 'rtt-80ms', rttMs: 80, cdp: { offline: false, latency: 80, downloadThroughput: -1, uploadThroughput: -1 } },
      { label: 'rtt-250ms', rttMs: 250, cdp: { offline: false, latency: 250, downloadThroughput: -1, uploadThroughput: -1 } },
    ])

    expect(() => parseNetworkProfiles('-10')).toThrow(/FIRST_PAINT_RTT_MS/)
    expect(() => parseNetworkProfiles('abc')).toThrow(/FIRST_PAINT_RTT_MS/)
  })

  it('records name-update layout shift without capturing Message bodies or sender names', async () => {
    expect(computeNameUpdateLayoutShift({ relabelGeometrySamples: [] })).toBe(0)
    expect(
      computeNameUpdateLayoutShift({
        relabelGeometrySamples: [
          { bodyOffsetDeltaPx: 0, metaHeightDeltaPx: 0, rowHeightDeltaPx: 0, maxDeltaPx: 0 },
          { bodyOffsetDeltaPx: 43, metaHeightDeltaPx: 43, rowHeightDeltaPx: 43, maxDeltaPx: 43 },
        ],
      }),
    ).toBe(43)

    // End-to-end probe test: track the same row through メンバー -> named, ignore unrelated row
    // insertions, detect relabels even when another named row disappears, and retain numeric samples only.
    await withProbeGlobals(({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: 'org-1', expectedChannel: 'ch-1' })
      const app = doc.createElement('div')
      app.setAttribute('id', 'app')
      const list = doc.createElement('div')
      list.setAttribute('class', 'timeline-list')

      const makeRow = (initialSender: string, bodyText: string, geom: { rowHeight: number; metaHeight: number; contentOffset: number }) => {
        const item = doc.createElement('div')
        item.setAttribute('class', 'timeline-list__item')
        const meta = doc.createElement('header')
        meta.setAttribute('class', 'ui-message-row__meta')
        const sender = doc.createElement('span')
        sender.setAttribute('class', 'ui-message-row__sender')
        sender.textContent = initialSender
        const content = doc.createElement('div')
        content.setAttribute('class', 'ui-message-row__content')
        content.textContent = bodyText
        meta.appendChild(sender)
        item.appendChild(meta)
        item.appendChild(content)
        ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          ({ top: 100, height: geom.rowHeight } as DOMRect)
        ;(meta as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          ({ top: 100, height: geom.metaHeight } as DOMRect)
        ;(content as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          ({ top: 100 + geom.contentOffset, height: 24 } as DOMRect)
        return { item, sender, geom }
      }

      const placeholderRow = makeRow('メンバー', 'SECRET_MESSAGE_BODY_TEXT', { rowHeight: 60, metaHeight: 20, contentOffset: 24 })
      list.appendChild(placeholderRow.item)
      app.appendChild(list)
      doc.body.appendChild(app)

      triggerMutation()
      const probe = win.__fp345 as {
        timelineVisibleMs: number | null
        firstNamedRowMs: number | null
        lastNameUpdateMs: number | null
        relabelGeometrySamples: Array<{ bodyOffsetDeltaPx: number; metaHeightDeltaPx: number; rowHeightDeltaPx: number; maxDeltaPx: number }>
      }
      expect(probe.timelineVisibleMs).not.toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()
      expect(probe.relabelGeometrySamples).toEqual([])

      // An unrelated newly inserted named row must NOT count as a relabel.
      const insertedNamedRow = makeRow('INSERTED_OTHER_AUTHOR', 'OTHER_BODY', { rowHeight: 60, metaHeight: 20, contentOffset: 24 })
      list.appendChild(insertedNamedRow.item)
      triggerMutation()
      expect(probe.firstNamedRowMs).not.toBeNull()
      expect(probe.lastNameUpdateMs).toBeNull()
      expect(probe.relabelGeometrySamples).toEqual([])

      // Remove the unrelated named row at the same time as placeholderRow relabels (net named count stays 1).
      // Tracking the same row element still detects the relabel and captures its 43 px shift.
      list.removeChild(insertedNamedRow.item)
      placeholderRow.sender.textContent = 'SECRET_SENDER_NAME'
      placeholderRow.geom.metaHeight = 63
      placeholderRow.geom.contentOffset = 67
      placeholderRow.geom.rowHeight = 103
      triggerMutation()

      expect(probe.lastNameUpdateMs).not.toBeNull()
      expect(probe.relabelGeometrySamples).toEqual([
        { bodyOffsetDeltaPx: 43, metaHeightDeltaPx: 43, rowHeightDeltaPx: 43, maxDeltaPx: 43 },
      ])

      Object.assign(probe, {
        fcpMs: 90,
        wsConnectStartMs: 110,
        wsOpenMs: 120,
        wsSubscribeSentMs: 125,
        wsSubscribedMs: 140,
      })
      const metrics = await extractRunMetricsInPage({
        run: 1,
        expectedOrg: 'org-1',
        expectedChannel: 'ch-1',
        settleTimeoutMs: 0,
      })
      expect(metrics.nameUpdateLayoutShift).toBe(43)
      const serialized = JSON.stringify(metrics)
      expect(serialized).not.toContain('SECRET_MESSAGE_BODY_TEXT')
      expect(serialized).not.toContain('SECRET_SENDER_NAME')
      expect(serialized).not.toContain('INSERTED_OTHER_AUTHOR')
    })())
  })

  it('excludes rows detached or with zero rect before the animation-frame sample instead of counting them as shifts', async () => {
    await withProbeGlobals(({ doc, win, triggerMutation }) => (async () => {
      const rafQueue: Array<() => void> = []
      const g = globalThis as Record<string, unknown>
      g.requestAnimationFrame = (cb: () => void) => {
        rafQueue.push(cb)
        return rafQueue.length
      }
      const flushRaf = () => {
        while (rafQueue.length > 0) rafQueue.shift()!()
      }

      installFirstPaintProbe({ expectedOrg: 'org-1', expectedChannel: 'ch-1' })
      const app = doc.createElement('div')
      app.setAttribute('id', 'app')
      const list = doc.createElement('div')
      list.setAttribute('class', 'timeline-list')
      app.appendChild(list)
      doc.body.appendChild(app)

      const makeRow = (initialSender: string, geom: { rowHeight: number; metaHeight: number; contentOffset: number; width?: number }) => {
        const item = doc.createElement('div')
        item.setAttribute('class', 'timeline-list__item')
        const meta = doc.createElement('header')
        meta.setAttribute('class', 'ui-message-row__meta')
        const sender = doc.createElement('span')
        sender.setAttribute('class', 'ui-message-row__sender')
        sender.textContent = initialSender
        const content = doc.createElement('div')
        content.setAttribute('class', 'ui-message-row__content')
        content.textContent = 'BODY_DETACHED_CHECK'
        meta.appendChild(sender)
        item.appendChild(meta)
        item.appendChild(content)
        ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          item.isConnected
            ? ({ top: 100, width: geom.width ?? 300, height: geom.rowHeight } as DOMRect)
            : ({ top: 0, width: 0, height: 0 } as DOMRect)
        ;(meta as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          meta.isConnected
            ? ({ top: 100, width: geom.width ?? 300, height: geom.metaHeight } as DOMRect)
            : ({ top: 0, width: 0, height: 0 } as DOMRect)
        ;(content as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          content.isConnected
            ? ({ top: 100 + geom.contentOffset, width: geom.width ?? 300, height: geom.rowHeight > 0 ? 24 : 0 } as DOMRect)
            : ({ top: 0, width: 0, height: 0 } as DOMRect)
        return { item, sender, geom }
      }

      // Case 1: row is detached before the rAF sample runs.
      const detachedRow = makeRow('メンバー', { rowHeight: 60, metaHeight: 20, contentOffset: 24 })
      list.appendChild(detachedRow.item)
      triggerMutation()
      flushRaf()

      detachedRow.sender.textContent = 'DETACHED_AUTHOR_NAME'
      triggerMutation()
      list.removeChild(detachedRow.item)
      flushRaf()

      const probe = win.__fp345 as {
        relabelGeometrySamples: Array<{ maxDeltaPx: number }>
        relabelGeometryExcluded?: { detached: number; zeroRect: number }
      }
      expect(probe.relabelGeometrySamples).toEqual([])
      expect(probe.relabelGeometryExcluded).toEqual({ detached: 1, zeroRect: 0 })

      // Case 2: connected row collapses to a zero rect before the rAF sample runs.
      const zeroRectRow = makeRow('メンバー', { rowHeight: 60, metaHeight: 20, contentOffset: 24 })
      list.appendChild(zeroRectRow.item)
      triggerMutation()
      flushRaf()

      zeroRectRow.sender.textContent = 'ZERO_RECT_AUTHOR_NAME'
      triggerMutation()
      zeroRectRow.geom.rowHeight = 0
      zeroRectRow.geom.metaHeight = 0
      zeroRectRow.geom.contentOffset = 0
      zeroRectRow.geom.width = 0
      flushRaf()

      expect(probe.relabelGeometrySamples).toEqual([])
      expect(probe.relabelGeometryExcluded).toEqual({ detached: 1, zeroRect: 1 })

      Object.assign(probe, {
        fcpMs: 90,
        wsConnectStartMs: 110,
        wsOpenMs: 120,
        wsSubscribeSentMs: 125,
        wsSubscribedMs: 140,
      })
      const metrics = await extractRunMetricsInPage({
        run: 1,
        expectedOrg: 'org-1',
        expectedChannel: 'ch-1',
        settleTimeoutMs: 0,
      })
      expect(metrics.nameUpdateLayoutShift).toBe(0)
      expect(metrics.relabelGeometryExcluded).toEqual({ detached: 1, zeroRect: 1 })
      const serialized = JSON.stringify(metrics)
      expect(serialized).not.toContain('DETACHED_AUTHOR_NAME')
      expect(serialized).not.toContain('ZERO_RECT_AUTHOR_NAME')
      expect(serialized).not.toContain('BODY_DETACHED_CHECK')
    })())
  })

  it('keeps default load CellSummary output keys unchanged', () => {
    const run: RunMetrics = {
      run: 1,
      ttfbMs: 10,
      htmlEndMs: 20,
      htmlTransferBytes: 1000,
      fcpMs: 140,
      blankScreenMs: 140,
      jsEndMs: 100,
      cssEndMs: 80,
      wasmEndMs: 110,
      assetsEndMs: 110,
      assetsTransferBytes: 50000,
      appMountMs: 150,
      wsConnectStartMs: 160,
      wsOpenMs: 180,
      wsSubscribeSentMs: 185,
      wsSubscribedMs: 210,
      timelineVisibleMs: 310,
      timelinePaintedMs: 325,
      firstNamedRowMs: 330,
      directoryStartMs: 350,
      authorLookupStartMs: 190,
      apiCalls: [],
      channelReads: {
        valid: true,
        status: 'valid',
        invalidReasons: [],
        reads: [],
        countsByClass: { 'O5-only': 0, startup: 0, composite: 0, empty: 0, unknown: 0 },
        countedReads: 0,
      },
      timingChain: [],
    }
    const summary = summarizeCell('/', '/', 'unthrottled', 'warm', [run])
    expect(Object.keys(summary)).toEqual([
      'pathLabel',
      'path',
      'network',
      'cache',
      'runs',
      'ttfbMs',
      'fcpMs',
      'blankScreenMs',
      'assetsEndMs',
      'jsEndMs',
      'cssEndMs',
      'wasmEndMs',
      'appMountMs',
      'wsSubscribedMs',
      'timelineVisibleMs',
      'firstNamedRowMs',
      'nameUpdateLayoutShift',
      'directoryStartMs',
      'authorLookupStartMs',
      'assetsTransferBytes',
      'htmlTransferBytes',
      'apiByLabel',
      'channelReads',
      'timingChain',
    ])
  })
})
