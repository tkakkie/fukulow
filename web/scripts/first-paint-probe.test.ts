import { describe, expect, it } from 'vitest'
import { installFirstPaintProbe } from './first-paint.ts'
import { extractPhaseMetricsInPage } from './first-paint-scenarios.ts'
import {
  CHANNEL_FIRST_VISIT_ID,
  HOT_CHANNEL_ID,
  ORG_A_ID,
  ORG_B_ID,
  SWITCH_BACK_CHANNEL_2_ID,
  classifyChannelFirstVisitRun,
  classifyOrgSwitchRun,
  isOrgBChannelPathname,
  summarizeChannelFirstVisitCell,
} from './first-paint-scenarios-summary.ts'
import { md5Uuid, withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'

it('counts the target pre-click first page once in the intent cell’s API totals', async () => {
  const pathname = `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`
  const path = `/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`
  await withScenarioProbeGlobals(pathname, async ({ win }) => {
    installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
    const fetch = win.fetch as typeof globalThis.fetch
    await (await fetch(path)).json()
    const probe = win.__fp345 as { apiCalls: unknown[]; beginPhase(opts: Record<string, unknown>): void }
    const firstPage = { path, apiStartIndex: probe.apiCalls.length }
    await (await fetch(path.replace(CHANNEL_FIRST_VISIT_ID, HOT_CHANNEL_ID))).json()
    await (await fetch(`${path}?before_position=42`)).json()
    await (await fetch(path)).json()
    probe.beginPhase({ expectedOrg: ORG_A_ID, expectedChannel: CHANNEL_FIRST_VISIT_ID })

    const options = { settleTimeoutMs: 0, firstPage }
    const clickOnly = await extractPhaseMetricsInPage(options)
    expect(clickOnly.apiCalls).toEqual([])
    const intent = await extractPhaseMetricsInPage({ ...options, includePrefetchInApiCalls: true })
    const run = classifyChannelFirstVisitRun({
      ...intent, run: 1, targetChannelMatched: true,
      timelineVisibleMs: 1, timelinePaintedMs: 2, firstNamedRowMs: 3,
    }, { requireAuthorLookup: false, intentDelayMs: 25 })
    const cell = summarizeChannelFirstVisitCell({ label: 'unthrottled', rttMs: null, cdp: null }, [run])
    expect(run.intentPrefetch).toMatchObject({ hit: true, prefetchRequests: 1, selectionRequests: 0 })
    expect(Object.keys(cell.apiByPath)).toEqual(['GET /api/v1/orgs/{org}/channels/{channel}/timeline'])
    expect(Object.values(cell.apiByPath)[0].count).toBe(1)

    await (await fetch(path)).json()
    const withSelectionRead = await extractPhaseMetricsInPage({ ...options, includePrefetchInApiCalls: true })
    expect(withSelectionRead.apiCalls.map(call => call.path)).toEqual([
      '/api/v1/orgs/{org}/channels/{channel}/timeline',
      '/api/v1/orgs/{org}/channels/{channel}/timeline',
    ])
  })
})

it('captures only the cancelled target first page, including aborts after response headers', async () => {
  const pathname = `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`
  const path = `/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/topics/first/messages`
  await withScenarioProbeGlobals(pathname, async ({ win }) => {
    win.fetch = async (input: string, init?: RequestInit) => {
      if (input.endsWith('failed')) throw new TypeError('network failure')
      if (!init?.signal) return new Response('{}')
      const signal = init.signal
      if (input.endsWith('headers')) {
        return new Promise<Response>((_, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true })
        })
      }
      return new Response(new ReadableStream({
        start(stream) {
          signal.addEventListener('abort', () => stream.error(signal.reason), { once: true })
        },
      }))
    }
    installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID, trackIntentOutcome: true })
    const fetch = win.fetch as typeof globalThis.fetch
    await (await fetch(path)).json()
    const firstPage = { path, apiStartIndex: 1 }
    await (await fetch(path.replace('/first/', '/other/'))).json()
    await (await fetch(`${path}?after_seq=42`)).json()
    await (await fetch(path)).json()
    const controller = new AbortController()
    const headersRejected = expect(fetch(`${path}?test=headers`, { signal: controller.signal })).rejects.toHaveProperty('name', 'AbortError')
    const response = await fetch(path, { signal: controller.signal })
    const bodyRejected = expect(response.json()).rejects.toHaveProperty('name', 'AbortError')
    await expect(fetch(`${path}?test=failed`)).rejects.toThrow('network failure')
    const before = await extractPhaseMetricsInPage({ settleTimeoutMs: 0, firstPage, intentCancel: true })
    expect(before.cancelledFirstPageCalls?.map(call => call.outcome)).toEqual(['completed', 'pending', 'pending', 'failed'])
    controller.abort()
    await Promise.all([headersRejected, bodyRejected])
    const after = await extractPhaseMetricsInPage({ settleTimeoutMs: 1_000, firstPage, intentCancel: true })
    expect(after.cancelledFirstPageCalls?.map(call => call.outcome)).toEqual(['completed', 'aborted', 'aborted', 'failed'])
    expect(after.firstPageCalls).toBeUndefined()
  })
})

describe('first-paint probe mid-page phases, rAF epoch, MutationObserver, and WebSocket subscribed filter', () => {
  it('generalized probe supports mid-page org-switch and switch-back phases without leaking data', async () => {
    const orgBChannel = md5Uuid('chan-b-1')
    await withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, ({ doc, win, triggerMutation, emitWsMessage }) => (async () => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const fetchFn = win.fetch as typeof fetch
      const WsCtor = win.WebSocket as new (url: string) => unknown
      new WsCtor('wss://localhost/api/v1/ws')

      const main = doc.createElement('main')
      main.setAttribute('id', 'main-content')
      const list = doc.createElement('div')
      list.setAttribute('class', 'timeline-list')

      const makeMsgRow = (id: string, senderName: string, visibleRect = true) => {
        const item = doc.createElement('li')
        item.setAttribute('class', 'timeline-list__item')
        item.setAttribute('data-message-id', id)
        const sender = doc.createElement('span')
        sender.setAttribute('class', 'ui-message-row__sender')
        sender.textContent = senderName
        item.appendChild(sender)
        ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
          visibleRect
            ? ({ top: 100, left: 100, bottom: 160, right: 500, width: 400, height: 60 } as DOMRect)
            : ({ top: 0, left: 0, bottom: 0, right: 0, width: 0, height: 0 } as DOMRect)
        return item
      }

      const orgARow = makeMsgRow('msg-org-a-1', 'SECRET_ORG_A_USER')
      list.appendChild(orgARow)
      main.appendChild(list)
      doc.body.appendChild(main)
      triggerMutation()

      // Pre-switch API call must not appear in phase metrics.
      await fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${HOT_CHANNEL_ID}/timeline`)

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        timelineVisibleMs: number | null
        firstNamedRowMs: number | null
        firstRowMs: number | null
        skeletonSeen: boolean
      }

      // Phase 1: org-switch to Org B
      probe.beginPhase({
        expectedOrg: ORG_B_ID,
        expectedChannel: null,
        templateAnyChannel: true,
        expectedUrlPrefix: `/o/${ORG_B_ID}/c/`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })

      // Old Org A DOM + URL must not satisfy Org B milestones.
      triggerMutation()
      expect(probe.timelineVisibleMs).toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      await fetchFn(`/api/v1/orgs/${ORG_B_ID}/me`)
      await fetchFn(`/api/v1/orgs/${ORG_B_ID}/startup`)
      await fetchFn(`/api/v1/orgs/${ORG_B_ID}/channels/${orgBChannel}/timeline`)

      // Swap DOM to Org B row and update URL via replaceState.
      list.removeChild(orgARow)
      const orgBRow = makeMsgRow('msg-org-b-1', 'SECRET_ORG_B_USER')
      list.appendChild(orgBRow)
      ;(win.history as History).replaceState(null, '', `/o/${ORG_B_ID}/c/${orgBChannel}`)

      const orgSnap = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(isOrgBChannelPathname(orgSnap.pathname)).toBe(true)
      expect(orgSnap.timelineVisibleMs).not.toBeNull()
      expect(orgSnap.timelinePaintedMs).not.toBeNull()
      expect(orgSnap.firstNamedRowMs).not.toBeNull()
      expect(orgSnap.apiCalls.map((c) => c.path)).toEqual([
        '/api/v1/orgs/{org}/me',
        '/api/v1/orgs/{org}/startup',
        '/api/v1/orgs/{org}/channels/{channel}/timeline',
      ])
      const orgClassified = classifyOrgSwitchRun({
        run: 1,
        targetChannelIsOrgB: isOrgBChannelPathname(orgSnap.pathname),
        timelineVisibleMs: orgSnap.timelineVisibleMs,
        timelinePaintedMs: orgSnap.timelinePaintedMs,
        firstNamedRowMs: orgSnap.firstNamedRowMs,
        apiCalls: orgSnap.apiCalls,
      })
      const orgJson = JSON.stringify(orgClassified)
      expect(orgJson).not.toContain(orgBChannel)
      expect(orgJson).not.toContain('SECRET_ORG_B_USER')
      expect(orgJson).not.toContain('SECRET_ORG_A_USER')

      // Phase 2: switch-back to c1 with Skeleton detection and WS resubscribe.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`)
      // Show Timeline Skeleton before c1 row renders.
      const skeleton = doc.createElement('div')
      skeleton.setAttribute('class', 'ui-skeleton')
      skeleton.setAttribute('aria-busy', 'true')
      skeleton.setAttribute('aria-label', 'メッセージを読み込み中')
      main.appendChild(skeleton)
      triggerMutation()
      expect(probe.skeletonSeen).toBe(true)
      expect(probe.firstRowMs).toBeNull()

      // Zero-box row must not count as visible firstRowMs.
      const hiddenRow = makeMsgRow('msg-c1-zero', 'Sender', false)
      list.appendChild(hiddenRow)
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()

      // Real visible c1 row + WS subscribed event.
      main.removeChild(skeleton)
      list.appendChild(makeMsgRow('msg-c1-visible', 'Sender', true))
      triggerMutation()
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: HOT_CHANNEL_ID }))

      const sbSnap = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(sbSnap.firstRowMs).not.toBeNull()
      expect(sbSnap.timelinePaintedMs).not.toBeNull()
      expect(sbSnap.skeletonSeen).toBe(true)
      expect(sbSnap.wsResubscribedMs).not.toBeNull()

      // Phase 3: channel-first-visit to chan-a-51 (placeholder -> deactivated named row, ignoring pre-click c1 rows).
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`)
      triggerMutation()
      // Pre-click c1 rows still in DOM must not satisfy target milestones.
      expect(probe.timelineVisibleMs).toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      await fetchFn(`/api/v1/orgs/${ORG_A_ID}/channels/${CHANNEL_FIRST_VISIT_ID}/timeline`)
      const targetRow = makeMsgRow('msg-a51-1', 'メンバー', true)
      list.appendChild(targetRow)
      triggerMutation()
      expect(probe.timelineVisibleMs).not.toBeNull()
      expect(probe.firstNamedRowMs).toBeNull()

      await fetchFn(`/api/v1/orgs/${ORG_A_ID}/message-authors`, { method: 'POST' })
      targetRow.querySelector('.ui-message-row__sender')!.textContent = 'Former Member 1（無効）'
      triggerMutation()

      const cfvSnap = await extractPhaseMetricsInPage({ settleTimeoutMs: 0 })
      expect(cfvSnap.pathname).toBe(`/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`)
      expect(cfvSnap.timelineVisibleMs).not.toBeNull()
      expect(cfvSnap.timelinePaintedMs).not.toBeNull()
      expect(cfvSnap.firstNamedRowMs).not.toBeNull()
      expect(cfvSnap.apiCalls.map((c) => `${c.method} ${c.path}`)).toEqual([
        'GET /api/v1/orgs/{org}/channels/{channel}/timeline',
        'POST /api/v1/orgs/{org}/message-authors',
      ])
    })())
  })

  it('keeps MutationObserver options unchanged from 40af9b17 for load, org-switch, and channel-first-visit and expands only for switch-back', () => {
    const expectedBaseOptions: MutationObserverInit = {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ['class', 'inert', 'aria-busy', 'hidden', 'aria-hidden', 'style'],
    }

    withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, ({ win, observerCalls }) => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      // load scenario: exact 40af9b17 options (no disabled, no aria-setsize).
      expect(observerCalls).toEqual([{ options: expectedBaseOptions }])

      const probe = win.__fp345 as { beginPhase: (opts: Record<string, unknown>) => number }

      // org-switch scenario: observer options stay unchanged from 40af9b17.
      probe.beginPhase({
        expectedOrg: ORG_B_ID,
        expectedChannel: null,
        templateAnyChannel: true,
        expectedUrlPrefix: `/o/${ORG_B_ID}/c/`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      expect(observerCalls).toEqual([{ options: expectedBaseOptions }])

      // channel-first-visit scenario: observer options stay unchanged from 40af9b17.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      expect(observerCalls).toEqual([{ options: expectedBaseOptions }])

      // switch-back scenario: expands attributeFilter with 'disabled' only (never 'aria-setsize').
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: HOT_CHANNEL_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
        trackSkeleton: true,
        snapshotPreviousRows: true,
        switchBackExpectedRowCount: 50,
      })
      expect(observerCalls).toHaveLength(2)
      expect(observerCalls[1].options).toEqual({
        ...expectedBaseOptions,
        attributeFilter: ['class', 'inert', 'aria-busy', 'hidden', 'aria-hidden', 'style', 'disabled'],
      })

      // Returning to a non-switch-back phase restores exact 40af9b17 options.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
        templateAnyChannel: false,
        expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
        trackSkeleton: false,
        snapshotPreviousRows: true,
      })
      expect(observerCalls).toHaveLength(3)
      expect(observerCalls[2].options).toEqual(expectedBaseOptions)
    })
  })

  it('ignores stale checkDom rAF callbacks from a prior phase after beginPhase advances phaseEpoch', () => {
    withScenarioProbeGlobals(
      `/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`,
      ({ doc, win, triggerMutation, flushRaf }) => {
        installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
        const main = doc.createElement('main')
        main.setAttribute('id', 'main-content')
        const list = doc.createElement('ul')
        list.setAttribute('class', 'timeline-list')
        main.appendChild(list)
        doc.body.appendChild(main)

        const makeRow = (id: string) => {
          const item = doc.createElement('li')
          item.setAttribute('class', 'timeline-list__item')
          item.setAttribute('data-message-id', id)
          ;(item as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
            ({ top: 100, left: 100, bottom: 160, right: 500, width: 400, height: 60 } as DOMRect)
          return item
        }

        const probe = win.__fp345 as {
          beginPhase: (opts: Record<string, unknown>) => number
          firstRowMs: number | null
          timelineVisibleMs: number | null
          timelinePaintedMs: number | null
        }

        // Phase 1: queues both non-switch-back checkDom rAFs (firstRowMs + timelineVisibleMs) while deferred.
        probe.beginPhase({
          expectedOrg: ORG_A_ID,
          expectedChannel: SWITCH_BACK_CHANNEL_2_ID,
          expectedUrlPrefix: `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`,
          snapshotPreviousRows: true,
        })
        ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${SWITCH_BACK_CHANNEL_2_ID}`)
        list.appendChild(makeRow('phase1-row'))
        triggerMutation()
        expect(probe.firstRowMs).not.toBeNull()
        expect(probe.timelineVisibleMs).not.toBeNull()
        expect(probe.timelinePaintedMs).toBeNull()

        // Immediately start Phase 2 before Phase 1's queued rAFs fire.
        probe.beginPhase({
          expectedOrg: ORG_A_ID,
          expectedChannel: CHANNEL_FIRST_VISIT_ID,
          expectedUrlPrefix: `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`,
          snapshotPreviousRows: true,
        })
        expect(probe.timelinePaintedMs).toBeNull()

        // Flushing Phase 1's stale rAFs must NOT stamp Phase 2's timelinePaintedMs.
        expect(flushRaf()).toBe(2)
        expect(probe.timelinePaintedMs).toBeNull()

        // Once Phase 2's own row renders and its rAF fires, timelinePaintedMs is stamped.
        ;(win.history as History).pushState(null, '', `/o/${ORG_A_ID}/c/${CHANNEL_FIRST_VISIT_ID}`)
        list.appendChild(makeRow('phase2-row'))
        triggerMutation()
        expect(probe.timelinePaintedMs).toBeNull()
        expect(flushRaf()).toBe(2)
        expect(probe.timelinePaintedMs).not.toBeNull()
      },
      { deferRaf: true },
    )
  })

  it('records wsSubscribedMs only when subscribed frame channel_id matches expectedChannel (or any when expectedChannel is null)', () => {
    withScenarioProbeGlobals(`/o/${ORG_A_ID}/c/${HOT_CHANNEL_ID}`, ({ win, emitWsMessage }) => {
      installFirstPaintProbe({ expectedOrg: ORG_A_ID, expectedChannel: HOT_CHANNEL_ID })
      const WsCtor = win.WebSocket as new (url: string) => unknown
      new WsCtor('wss://localhost/api/v1/ws')

      const probe = win.__fp345 as {
        beginPhase: (opts: Record<string, unknown>) => number
        wsSubscribedMs: number | null
      }

      // Wrong channel_id and missing channel_id are ignored while expectedChannel is HOT_CHANNEL_ID.
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: SWITCH_BACK_CHANNEL_2_ID }))
      expect(probe.wsSubscribedMs).toBeNull()
      emitWsMessage(JSON.stringify({ type: 'subscribed' }))
      expect(probe.wsSubscribedMs).toBeNull()

      // Matching channel_id records wsSubscribedMs.
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: HOT_CHANNEL_ID }))
      expect(probe.wsSubscribedMs).not.toBeNull()

      // Mid-page phase with expectedChannel set ignores other channels and records on match.
      probe.beginPhase({
        expectedOrg: ORG_A_ID,
        expectedChannel: CHANNEL_FIRST_VISIT_ID,
      })
      expect(probe.wsSubscribedMs).toBeNull()
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: HOT_CHANNEL_ID }))
      expect(probe.wsSubscribedMs).toBeNull()
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: CHANNEL_FIRST_VISIT_ID }))
      expect(probe.wsSubscribedMs).not.toBeNull()

      // Mid-page phase with expectedChannel: null (e.g. org-switch) accepts any subscribed frame.
      probe.beginPhase({
        expectedOrg: ORG_B_ID,
        expectedChannel: null,
      })
      expect(probe.wsSubscribedMs).toBeNull()
      emitWsMessage(JSON.stringify({ type: 'subscribed', channel_id: md5Uuid('chan-b-1') }))
      expect(probe.wsSubscribedMs).not.toBeNull()
    })
  })
})
