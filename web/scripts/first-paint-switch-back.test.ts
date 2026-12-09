import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { MiniDocument } from '../src/svelte-dom-test-helpers.ts'
import { installFirstPaintProbe } from './first-paint-probe.ts'
import { parseNetworkProfiles } from './first-paint.ts'
import { measureSwitchBackRun, verifySwitchBackExpectedRowCount } from './first-paint-scenarios.ts'
import {
  HOT_CHANNEL_ID,
  ORG_A_ID,
  SWITCH_BACK_CHANNEL_2_ID,
  SWITCH_BACK_EXPECTED_ROWS_CAP,
  SWITCH_BACK_FIXTURE_HELD_ROWS,
  SWITCH_BACK_FIXTURE_SOURCE,
  computeSwitchBackExpectedRowCount,
  resolveSwitchBackPostClickFailure,
  summarizeSwitchBackCell,
  type PhaseMetricsSnapshot,
} from './first-paint-scenarios-summary.ts'
import { withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'

describe('first-paint switch-back readiness and runner (#1183)', () => {
  it('fixes switch-back expectedRowCount from shared fixture before warm-up and aborts on server window disagreement', async () => {
    expect(SWITCH_BACK_EXPECTED_ROWS_CAP).toBe(50)
    expect(SWITCH_BACK_FIXTURE_SOURCE).toBe('load/hot-plans/seed.sql')
    expect(SWITCH_BACK_FIXTURE_HELD_ROWS).toBe(100_000)
    expect(computeSwitchBackExpectedRowCount(0)).toBe(0)
    expect(computeSwitchBackExpectedRowCount(12)).toBe(12)
    expect(computeSwitchBackExpectedRowCount(50)).toBe(50)
    expect(computeSwitchBackExpectedRowCount(100)).toBe(50)
    expect(() => computeSwitchBackExpectedRowCount(-1)).toThrow(/serverHeldRows/)

    const mockApi50 = {
      get: vi.fn(async () => ({
        status: () => 200,
        json: async () => ({ authors: { identities: [] }, items: Array.from({ length: 50 }, (_, i) => ({ kind: 'message', id: `m-${i}` })) }),
      })),
    }
    const fixed50 = await verifySwitchBackExpectedRowCount(mockApi50 as never)
    expect(fixed50).toEqual({
      source: SWITCH_BACK_FIXTURE_SOURCE,
      fixtureHeldRows: SWITCH_BACK_FIXTURE_HELD_ROWS,
      expectedRowCount: 50,
      serverWindowRows: 50,
      verifiedBeforeWarmup: true,
    })
    expect(mockApi50.get).toHaveBeenCalledWith(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)

    // Held < 50 fixture agrees when server window matches.
    const mockApi12 = {
      get: vi.fn(async () => ({
        status: () => 200,
        json: async () => ({ authors: { identities: [] }, items: Array.from({ length: 12 }, (_, i) => ({ kind: 'message', id: `m-${i}` })) }),
      })),
    }
    const fixed12 = await verifySwitchBackExpectedRowCount(mockApi12 as never, {
      fixtureHeldRows: 12,
      fixtureSource: 'small-fixture.sql',
    })
    expect(fixed12).toEqual({
      source: 'small-fixture.sql',
      fixtureHeldRows: 12,
      expectedRowCount: 12,
      serverWindowRows: 12,
      verifiedBeforeWarmup: true,
    })

    // Server window disagreeing with fixed fixture expectation must abort with a clear setup failure.
    await expect(
      verifySwitchBackExpectedRowCount(mockApi12 as never, { fixtureHeldRows: SWITCH_BACK_FIXTURE_HELD_ROWS }),
    ).rejects.toThrow(/Setup failure.*disagrees with fixed fixture expectation/)
    await expect(
      verifySwitchBackExpectedRowCount(mockApi50 as never, { fixtureHeldRows: 12 }),
    ).rejects.toThrow(/Setup failure.*disagrees with fixed fixture expectation/)

    // Verify first-paint.ts fixes and verifies switchBackReadiness before any warm-up navigation.
    const harnessSrc = readFileSync(new URL('./first-paint.ts', import.meta.url), 'utf8')
    const verifyIdx = harnessSrc.indexOf('await verifySwitchBackExpectedRowCount(')
    const warmupIdx = harnessSrc.indexOf('Running ${warmupRuns} warm-up navigations')
    expect(verifyIdx).toBeGreaterThan(-1)
    expect(warmupIdx).toBeGreaterThan(-1)
    expect(verifyIdx).toBeLessThan(warmupIdx)
  })

  it('switch-back readiness counts non-zero visible rows in .timeline-list with >=1 intersecting .timeline-scroll, requires no Skeleton and not loading, and supports held < 50', async () => {
    const makeScrollport = (doc: MiniDocument, rect = { top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400 }) => {
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll')
      ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return scroll
    }
    const makeRow = (
      doc: MiniDocument,
      id: string,
      opts: { setSize?: number; rect?: { top: number; left: number; bottom: number; right: number; width: number; height: number } } = {},
    ) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      if (opts.setSize !== undefined) item.setAttribute('aria-setsize', String(opts.setSize))
      const rect = opts.rect ?? { top: 120, left: 20, bottom: 180, right: 420, width: 400, height: 60 }
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return item
    }

    // Negative test 1: aria-setsize=50 on 1 or 12 rows, or overscan rows outside .timeline-scroll (even inside browser viewport),
    // or zero-box rows must NOT satisfy the 50-row gate.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      // Single mounted row with aria-setsize=50 must NOT satisfy the 50-row gate.
      list.appendChild(makeRow(doc, 'msg-1', { setSize: 50 }))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // 49 visible non-zero rows + 1 hidden row + 1 zero-box row must STILL NOT be ready.
      for (let i = 2; i <= 49; i++) list.appendChild(makeRow(doc, `msg-${i}`, { setSize: 50 }))
      const hiddenRow = makeRow(doc, 'msg-hidden', { setSize: 50 })
      hiddenRow.setAttribute('hidden', '')
      const zeroBoxRow = makeRow(doc, 'msg-zero', {
        setSize: 50,
        rect: { top: 120, left: 20, bottom: 120, right: 20, width: 0, height: 0 },
      })
      list.appendChild(hiddenRow)
      list.appendChild(zeroBoxRow)
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // 50th non-zero visible row in .timeline-list completes the gate -> ready.
      list.appendChild(makeRow(doc, 'msg-50'))
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // Negative test 2: Skeleton is rendered, even with 50 visible rows intersecting .timeline-scroll and not loading.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
        skeletonSeen: boolean
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      const skeleton = doc.createElement('div')
      skeleton.setAttribute('class', 'ui-skeleton')
      skeleton.setAttribute('aria-busy', 'true')
      skeleton.setAttribute('aria-label', 'メッセージを読み込み中')
      main.appendChild(skeleton)
      for (let i = 1; i <= 50; i++) list.appendChild(makeRow(doc, `msg-${i}`))
      triggerMutation()
      expect(probe.skeletonSeen).toBe(true)
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Removing Skeleton satisfies all three conditions.
      main.removeChild(skeleton)
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // Negative test 3: main timeline is loading (in-flight GET /timeline or disabled older loader),
    // even with 50 visible rows intersecting .timeline-scroll and no Skeleton.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      let resolveTimeline!: () => void
      const pendingTimeline = new Promise<Response>((resolve) => {
        resolveTimeline = () => resolve(new Response('{"items":[]}', { status: 200 }))
      })
      win.fetch = vi.fn(async () => pendingTimeline)
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const fetchFn = win.fetch as typeof fetch

      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const olderWrap = doc.createElement('div')
      olderWrap.setAttribute('class', 'timeline-older')
      const olderBtn = doc.createElement('button')
      olderWrap.appendChild(olderBtn)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(olderWrap)
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      // Start an in-flight GET /timeline and render 50 visible rows with no Skeleton.
      const timelineReq = fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)
      for (let i = 1; i <= 50; i++) list.appendChild(makeRow(doc, `msg-${i}`))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Even after the fetch finishes, DOM loading indicator (.timeline-older button[disabled]) still blocks ready.
      olderBtn.setAttribute('disabled', '')
      resolveTimeline()
      const res = await timelineReq
      await res.json()
      await Promise.resolve()
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Clearing loading allows readiness to be recorded on that frame.
      olderBtn.removeAttribute('disabled')
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // min(50, held) rule with held < 50 (e.g. held = 12): 11 rows is not ready, 12 rows is ready.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: computeSwitchBackExpectedRowCount(12),
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      for (let i = 1; i <= 11; i++) list.appendChild(makeRow(doc, `small-${i}`))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      list.appendChild(makeRow(doc, 'small-12'))
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())
  })

  it('switch-back readiness accepts a virtualized window: fewer mounted rows are ready only when aria-setsize reaches the expected count and the rows fill the scrollport', async () => {
    const scrollRect = { top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400 }
    const row = (doc: MiniDocument, id: string, top: number, setSize: number) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      item.setAttribute('aria-setsize', String(setSize))
      const rect = { top, left: 20, bottom: top + 60, right: 420, width: 400, height: 60 }
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return item
    }
    const run = async (rows: Array<{ top: number; setSize: number }>) => {
      let ready = false
      await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
        installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
        const main = doc.createElement('main')
        main.setAttribute('id', 'main-content')
        const scroll = doc.createElement('div')
        scroll.setAttribute('class', 'timeline-scroll')
        ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => scrollRect as DOMRect
        const list = doc.createElement('ul')
        list.setAttribute('class', 'timeline-list')
        scroll.appendChild(list)
        main.appendChild(scroll)
        doc.body.appendChild(main)
        const probe = win.__fp345 as { beginPhase: (opts: Record<string, unknown>) => number; firstRowMs: number | null }
        probe.beginPhase({
          expectedOrg: ORG_A_ID,
          expectedChannel: HOT_CHANNEL_ID,
          expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
          trackSkeleton: true,
          snapshotPreviousRows: true,
          switchBackExpectedRowCount: 50,
        })
        ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
        rows.forEach((r, k) => list.appendChild(row(doc, `v-${k}`, r.top, r.setSize)))
        triggerMutation()
        ready = probe.firstRowMs !== null
      })())
      return ready
    }
    // 12 mounted rows (VirtualRows' initial window) spanning past both scrollport edges, list of 50: ready.
    const window12 = Array.from({ length: 12 }, (_, k) => ({ top: 40 + k * 44, setSize: 50 }))
    expect(await run(window12)).toBe(true)
    // Same window but the list holds only 49 of the expected 50: not ready.
    expect(await run(window12.map((r) => ({ ...r, setSize: 49 })))).toBe(false)
    // List of 50 but the mounted rows fill only the top of the scrollport: not ready.
    expect(await run(Array.from({ length: 4 }, (_, k) => ({ top: 100 + k * 64, setSize: 50 })))).toBe(false)
    // List of 50 but the mounted rows leave the top of the scrollport empty: not ready.
    expect(await run(Array.from({ length: 4 }, (_, k) => ({ top: 300 + k * 64, setSize: 50 })))).toBe(false)
  })

  it('blocks readiness on pre-beginPhase target timeline GETs and rechecks rows, Skeleton, and loading on the paint frame', async () => {
    const makeScrollport = (doc: MiniDocument) => {
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll')
      ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
        ({ top: 100, left: 0, bottom: 500, right: 800, width: 800, height: 400 } as DOMRect)
      return scroll
    }
    const makeRow = (doc: MiniDocument, id: string) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
        ({ top: 120, left: 20, bottom: 180, right: 420, width: 400, height: 60 } as DOMRect)
      return item
    }

    // Case A: A target timeline GET started BEFORE beginPhase (while on c2) and still in flight must block readiness,
    // while an in-flight GET for c2 does not block c1 readiness.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      let resolveTargetTimeline!: () => void
      const pendingTarget = new Promise<Response>((resolve) => {
        resolveTargetTimeline = () => resolve(new Response('{"items":[]}', { status: 200 }))
      })
      const pendingOther = new Promise<Response>(() => {})
      win.fetch = vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        return url.includes(HOT_CHANNEL_ID) ? pendingTarget : pendingOther
      })
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: SWITCH_BACK_CHANNEL_2_ID })
      const fetchFn = win.fetch as typeof fetch

      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      // Start both a c1 (target) GET and a c2 (other) GET BEFORE beginPhase.
      const prePhaseTargetReq = fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)
      void fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${SWITCH_BACK_CHANNEL_2_ID}/timeline`)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 5,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
      for (let i = 1; i <= 5; i++) list.appendChild(makeRow(doc, `pre-${i}`))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      // Resolving the pre-beginPhase target timeline GET unblocks readiness (even while c2's GET is still pending).
      resolveTargetTimeline()
      const res = await prePhaseTargetReq
      await res.json()
      await Promise.resolve()
      await Promise.resolve()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // Case B: With deferred rAF, if rows, Skeleton, or loading regresses before the paint frame fires,
    // the paint frame recheck fails and keeps waiting until all three hold on a paint frame.
    await withScenarioProbeGlobals(
      `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
      ({ doc, win, triggerMutation, flushRaf }) => (async () => {
        let resolveLateTimeline!: () => void
        const pendingLate = new Promise<Response>((resolve) => {
          resolveLateTimeline = () => resolve(new Response('{"items":[]}', { status: 200 }))
        })
        win.fetch = vi.fn(async () => pendingLate)
        installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
        const fetchFn = win.fetch as typeof fetch

        const main = doc.createElement('main')
        main.setAttribute('id', 'main-content')
        const scroll = makeScrollport(doc)
        const list = doc.createElement('ul')
        list.setAttribute('class', 'timeline-list')
        scroll.appendChild(list)
        main.appendChild(scroll)
        doc.body.appendChild(main)

        const probe = win.__fp345 as {
          beginPhase: (opts: Record<string, unknown>) => number
          firstRowMs: number | null
          timelinePaintedMs: number | null
        }
        probe.beginPhase({
          expectedOrg: ORG_A_ID,
          expectedChannel: HOT_CHANNEL_ID,
          expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
          trackSkeleton: true,
          snapshotPreviousRows: true,
          switchBackExpectedRowCount: 5,
        })
        ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
        const rows = Array.from({ length: 5 }, (_, i) => makeRow(doc, `raf-${i + 1}`))
        for (const r of rows) list.appendChild(r)

        // Sub-case B1: Skeleton appears before rAF fires.
        triggerMutation()
        const skeleton = doc.createElement('div')
        skeleton.setAttribute('class', 'ui-skeleton')
        main.appendChild(skeleton)
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()
        main.removeChild(skeleton)

        // Sub-case B2: Row count drops below expected before rAF fires.
        triggerMutation()
        list.removeChild(rows[4])
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()
        list.appendChild(rows[4])

        // Sub-case B3: Target timeline GET starts before rAF fires.
        triggerMutation()
        const lateReq = fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()

        // Once the late GET finishes and all three hold across the paint frame, readiness is recorded.
        resolveLateTimeline()
        const res = await lateReq
        await res.json()
        await Promise.resolve()
        await Promise.resolve()
        expect(flushRaf()).toBe(1)
        expect(probe.firstRowMs).not.toBeNull()
        expect(probe.timelinePaintedMs).not.toBeNull()
      })(),
      { deferRaf: true },
    )
  })

  it('counts post-click switch-back readiness timeouts as incomplete_page through measureSwitchBackRun even when target URL is never reached', async () => {
    const [rtt80] = parseNetworkProfiles('80')
    expect(resolveSwitchBackPostClickFailure({ timedOut: false })).toBeNull()
    expect(resolveSwitchBackPostClickFailure({ timedOut: true })).toBe('incomplete_page')

    let waitForFunctionCalls = 0
    let evaluateCalls = 0
    const mockPage = {
      addInitScript: vi.fn(async () => {}),
      goto: vi.fn(async () => null),
      waitForSelector: vi.fn(async () => null),
      waitForFunction: vi.fn(async () => {
        waitForFunctionCalls += 1
        // 1: start timeline on c1, 2: switch to c2, 3: post-click wait for switch-back to c1 -> times out.
        if (waitForFunctionCalls === 3) {
          throw new Error('page.waitForFunction: Timeout 30000ms exceeded.')
        }
        return null
      }),
      evaluate: vi.fn(async () => {
        evaluateCalls += 1
        if (evaluateCalls === 1) return true // clickedC2
        if (evaluateCalls === 2) return { ok: true as const } // clickedC1
        const snapshot: PhaseMetricsSnapshot = {
          pathname: `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
          phaseStartMs: 1000,
          timelineVisibleMs: null,
          timelinePaintedMs: null,
          firstNamedRowMs: null,
          firstRowMs: null,
          skeletonSeen: false,
          wsResubscribedMs: null,
          apiCalls: [],
        }
        return snapshot
      }),
      close: vi.fn(async () => {}),
    }
    const mockContext = {
      newPage: vi.fn(async () => mockPage),
      newCDPSession: vi.fn(async () => ({ send: vi.fn(async () => {}) })),
      close: vi.fn(async () => {}),
    }
    const mockBrowser = {
      newContext: vi.fn(async () => mockContext),
    }

    const neverReachedTargetUrl = await measureSwitchBackRun({
      browser: mockBrowser as never,
      viewport: { width: 1280, height: 800 },
      storageState: { cookies: [], origins: [] },
      baseUrl: 'http://127.0.0.1:4173',
      network: rtt80,
      runNumber: 1,
      expectedRowCount: 50,
      settleMs: 0,
      installProbe: () => {},
    })

    expect(waitForFunctionCalls).toBe(3)
    expect(neverReachedTargetUrl.valid).toBe(false)
    expect(neverReachedTargetUrl.invalidReason).toBe('incomplete_page')
    expect(neverReachedTargetUrl.targetChannelMatched).toBe(false)

    const summary = summarizeSwitchBackCell(rtt80, [neverReachedTargetUrl])
    expect(summary.incompletePageCount).toBe(1)
    expect(summary.readinessFailureCount).toBe(1)
    expect(summary.invalidReasons).toEqual({ incomplete_page: 1 })
    expect(summary.metEligible).toBe(false)
    expect(summary.comparisonStatus).toBe('INCONCLUSIVE')
  })

  it('passes the 50-row switch-back gate with realistic 32 px rows + 4 px gap in an 800 px viewport and requires >=1 row intersecting the scrollport', async () => {
    const makeScrollport = (
      doc: MiniDocument,
      rect = { top: 0, left: 0, bottom: 800, right: 1280, width: 1280, height: 800 },
    ) => {
      const scroll = doc.createElement('div')
      scroll.setAttribute('class', 'timeline-scroll')
      ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return scroll
    }
    const makeStackedRow = (doc: MiniDocument, id: string, index: number, topOffset = 0) => {
      const item = doc.createElement('li')
      item.setAttribute('class', 'timeline-list__item')
      item.setAttribute('data-message-id', id)
      const top = topOffset + index * (32 + 4)
      const rect = { top, left: 16, bottom: top + 32, right: 1200, width: 1184, height: 32 }
      ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => rect as DOMRect
      return item
    }

    // 50 rows of 32 px + 4 px gap in an 800 px scrollport: only 23 intersect [0, 800], yet all 50 are rendered non-zero and not hidden -> ready.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      for (let i = 0; i < 49; i++) list.appendChild(makeStackedRow(doc, `real-${i + 1}`, i))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()

      list.appendChild(makeStackedRow(doc, 'real-50', 49))
      triggerMutation()
      expect(probe.firstRowMs).not.toBeNull()
      expect(probe.timelinePaintedMs).not.toBeNull()
    })())

    // 50 rendered non-zero rows that are ALL outside the scrollport (0 intersecting) must NOT satisfy readiness.
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`, ({ doc, win, triggerMutation }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const scroll = makeScrollport(doc)
      const list = doc.createElement('ul')
      list.setAttribute('class', 'timeline-list')
      scroll.appendChild(list)
      main.appendChild(scroll)
      doc.body.appendChild(main)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        firstRowMs: number | null
        timelinePaintedMs: number | null
      }
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

      for (let i = 0; i < 50; i++) list.appendChild(makeStackedRow(doc, `offscreen-${i + 1}`, i, 900))
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      expect(probe.timelinePaintedMs).toBeNull()
    })())
  })

  it('records switch-back firstRowMs on the first ready animation frame rather than backdating to an earlier DOM sample', async () => {
    let fakeNow = 100
    const nowSpy = vi.spyOn(performance, 'now').mockImplementation(() => fakeNow)
    try {
      await withScenarioProbeGlobals(
        `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
        ({ doc, win, triggerMutation, flushRaf }) => (async () => {
          installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
          const main = doc.createElement('main')
          main.setAttribute('id', 'main-content')
          const scroll = doc.createElement('div')
          scroll.setAttribute('class', 'timeline-scroll')
          ;(scroll as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
            ({ top: 0, left: 0, bottom: 800, right: 1280, width: 1280, height: 800 } as DOMRect)
          const list = doc.createElement('ul')
          list.setAttribute('class', 'timeline-list')
          scroll.appendChild(list)
          main.appendChild(scroll)
          doc.body.appendChild(main)

          const probe = win.__fp345 as {
            beginPhase: (opts: Record<string, unknown>) => number
            firstRowMs: number | null
            timelinePaintedMs: number | null
          }
          fakeNow = 100
          probe.beginPhase({
            expectedOrg: ORG_A_ID,
            expectedChannel: HOT_CHANNEL_ID,
            expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
            trackSkeleton: true,
            snapshotPreviousRows: true,
            switchBackExpectedRowCount: 5,
          })
          ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)

          for (let i = 0; i < 5; i++) {
            const item = doc.createElement('li')
            item.setAttribute('class', 'timeline-list__item')
            item.setAttribute('data-message-id', `raf-ts-${i + 1}`)
            ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
              ({ top: i * 36, left: 16, bottom: i * 36 + 32, right: 1200, width: 1184, height: 32 } as DOMRect)
            list.appendChild(item)
          }

          // DOM becomes ready at t=110; paint frame arrives 15 ms later at t=125.
          fakeNow = 110
          triggerMutation()
          expect(probe.firstRowMs).toBeNull()
          expect(probe.timelinePaintedMs).toBeNull()

          fakeNow = 125
          expect(flushRaf()).toBe(1)
          expect(probe.firstRowMs).toBe(125)
          expect(probe.timelinePaintedMs).toBe(125)
        })(),
        { deferRaf: true },
      )
    } finally {
      nowSpy.mockRestore()
    }
  })
})
