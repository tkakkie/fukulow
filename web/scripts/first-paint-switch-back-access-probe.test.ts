import { expect, it, vi } from 'vitest'
import type { MiniElement } from '../src/svelte-dom-test-helpers.ts'
import {
  CONFIRMED_REFRESH_TIMEOUT_MS,
  holdAccessRefreshInPage,
  readAccessFramesInPage,
  refreshObservationInPage,
  releaseAccessRefreshInPage,
  returnToChannelInPage,
  waitForAccessTimelineInPage,
} from './first-paint-switch-back-access-probe.ts'
import { withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'
import { installFirstPaintProbe } from './first-paint-probe.ts'

const c1 = { expectedOrg: 'org', expectedChannel: 'c1', expectedUrlPrefix: '/c1' }
const refreshArgs = { org: 'org', waitLimitMs: CONFIRMED_REFRESH_TIMEOUT_MS }

function refresh(path: string, start: number, bodyReadEnd: number, opts: { search?: string; readId?: string; status?: number } = {}) {
  return { method: 'GET', rawPathname: `/api/v1/orgs/org/${path}`, search: opts.search ?? '',
    start, bodyReadEnd, end: bodyReadEnd, status: opts.status ?? 200, readId: opts.readId ?? null }
}

it('requires a completed periodic pair started in c2 within 40 s', () => {
  withScenarioProbeGlobals('/c2', ({ win }) => {
    const leftAt = performance.now() - 41_000
    const args = { ...refreshArgs, leftAt }
    const observe = (...apiCalls: ReturnType<typeof refresh>[]) => {
      win.__fp345 = { apiCalls, lastRoleInvalidationMs: null }
      return refreshObservationInPage(args)
    }
    const me = refresh('me', leftAt + 100, leftAt + 140)
    const channels = refresh('channels', leftAt + 100, leftAt + 160, { search: '?history_generation=g', readId: 'periodic' })
    const name = 'fukulow:read:channels'
    performance.mark(name, { detail: { id: 'periodic', reasons: ['periodic'] } })
    try {
      const missing = { refreshWaitMs: null, refreshCompleted: false }
      expect(observe(me)).toEqual(missing)
      expect(observe(me, { ...channels, bodyReadEnd: leftAt + 40_001 })).toEqual(missing)
      expect(observe(me, { ...channels, status: 500 })).toEqual(missing)
      expect(observe(me, { ...channels, readId: 'notice' })).toEqual(missing)
      expect(observe(me, { ...channels, search: '?archived=true' })).toEqual(missing)
      expect(observe({ ...me, start: leftAt - 1 }, channels)).toEqual(missing)
      expect(observe(me, channels)).toEqual({ refreshWaitMs: 160, refreshCompleted: true })
      win.__fp345 = { apiCalls: [me, channels], lastRoleInvalidationMs: leftAt + 5 }
      expect(refreshObservationInPage(args)).toEqual(missing)
    } finally {
      performance.clearMarks(name)
    }
  })
})

it('rejects either refresh endpoint in S2, including reads that were in flight at departure', () => {
  withScenarioProbeGlobals('/c2', ({ win }) => {
    const leftAt = performance.now()
    const args = { ...refreshArgs, leftAt, returnAt: leftAt + 1_000 }
    for (const endpoint of ['me', 'channels']) {
      const call = refresh(endpoint, leftAt - 1, leftAt + 50, { search: '?history_generation=g' })
      win.__fp345 = { apiCalls: [call] }
      expect(refreshObservationInPage(args)).toMatchObject({ refreshCompleted: true })
      win.__fp345 = { apiCalls: [{ ...call, status: 503, bodyReadEnd: undefined }] }
      expect(refreshObservationInPage(args)).toMatchObject({ refreshCompleted: true })
      win.__fp345 = { apiCalls: [{ ...call, bodyReadEnd: args.returnAt + 1 }] }
      expect(refreshObservationInPage(args)).toMatchObject({ refreshCompleted: false })
    }
  })
})

it('drains previous refreshes and holds only new access GETs through the return cutoff', async () => {
  await withScenarioProbeGlobals('/c2', async ({ win }) => {
    const sent = vi.fn(async (_path: string, _init?: RequestInit) => new Response('{}'))
    win.fetch = sent
    installFirstPaintProbe({ ...c1, trackAccessRefresh: true })
    const fetch = win.fetch as typeof globalThis.fetch
    const base = '/api/v1/orgs/org'
    const me = `${base}/me`
    const channels = `${base}/channels?history_generation=g`
    const prior = await fetch(me)
    expect(holdAccessRefreshInPage()).toBe(false)

    const heldMe = fetch(me).then((res) => res.json())
    const heldChannels = fetch(channels).then((res) => res.json())
    try {
      await prior.json()
      expect(holdAccessRefreshInPage()).toBe(true)
      const leftAt = performance.now()
      const timeline = `${base}/channels/c2/timeline`
      await fetch(timeline)
      await fetch(`${base}/channels`, { method: 'POST' })
      expect(sent.mock.calls.map(([path]) => path)).toEqual([me, timeline, `${base}/channels`])

      const returnAt = performance.now()
      const args = { ...refreshArgs, leftAt, returnAt }
      expect(refreshObservationInPage(args)).toMatchObject({ refreshCompleted: false })
      releaseAccessRefreshInPage()
      await Promise.all([heldMe, heldChannels])
      expect(sent.mock.calls.slice(-2).map(([path]) => path)).toEqual([me, channels])
      expect(refreshObservationInPage(args)).toMatchObject({ refreshCompleted: false })
      await fetch(me)
      expect(sent).toHaveBeenCalledTimes(6)
    } finally {
      releaseAccessRefreshInPage()
    }
  })
})

type VisibleElement = MiniElement & { checkVisibility: () => boolean; getBoundingClientRect: () => DOMRect }
function putOnScreen(element: MiniElement, top = 30, height = 80) {
  const visible = element as VisibleElement
  visible.checkVisibility = () => true
  visible.getBoundingClientRect = () => ({ top, bottom: top + height, left: 20, right: 300, width: 280, height }) as DOMRect
}

it('times an unscrolled virtualized S1 return whose Older control occupies the top of the scrollport', () => {
  withScenarioProbeGlobals('/c2', ({ doc, win, setPathname, flushRaf, triggerMutation }) => {
    installFirstPaintProbe(c1)
    const main = doc.createElement('main')
    main.setAttribute('id', 'main-content')
    const scroll = doc.createElement('div')
    scroll.setAttribute('class', 'timeline-scroll')
    putOnScreen(scroll, 80, 514)
    const older = doc.createElement('div')
    older.setAttribute('class', 'timeline-older')
    putOnScreen(older, 88, 32)
    older.appendChild(doc.createElement('button'))
    const list = doc.createElement('ul')
    list.setAttribute('class', 'timeline-list')
    doc.body.appendChild(main)
    main.appendChild(scroll)
    scroll.appendChild(older)
    scroll.appendChild(list)
    const getComputedStyle = win.getComputedStyle as (el: MiniElement) => { visibility: string; display: string }
    win.getComputedStyle = (el: MiniElement) => ({
      ...getComputedStyle(el), rowGap: el === scroll ? '8px' : '4px',
      ...(el === scroll ? { paddingTop: '8px', paddingBottom: '8px' } : {}),
    })
    const skeleton = doc.createElement('div')
    skeleton.setAttribute('class', 'ui-skeleton')
    const rows = Array.from({ length: 5 }, (_, i) => {
      const row = doc.createElement('li')
      row.setAttribute('data-message-id', `c1-${i}`)
      row.setAttribute('aria-setsize', '50')
      putOnScreen(row, 128 + 100 * i, 96)
      return row
    })
    const item = doc.createElement('li')
    item.setAttribute('class', 'channel-list__item')
    item.setAttribute('data-channel-id', 'c1')
    const button = doc.createElement('button')
    button.setAttribute('class', 'ui-list-row')
    doc.body.appendChild(item)
    item.appendChild(button)

    const clock = vi.spyOn(performance, 'now')
    try {
      clock.mockReturnValue(100)
      button.addEventListener('click', () => {
        setPathname('/c1')
        main.appendChild(skeleton)
        for (const row of rows) list.appendChild(row)
        triggerMutation()
      })
      const probe = win.__fp345 as { firstRowMs: number | null; timelinePaintedMs: number | null; skeletonSeen: boolean }
      expect(returnToChannelInPage({
        phase: { ...c1, trackSkeleton: true, switchBackExpectedRowCount: 50 },
        fromPath: '/c2', revoked: false, exposureBeforeSubscribed: false, seedIds: [],
      })).toBe(100)

      flushRaf()
      expect(probe).toMatchObject({ skeletonSeen: true, firstRowMs: null, timelinePaintedMs: null })
      main.removeChild(skeleton)
      rows.at(-1)!.setAttribute('hidden', '')
      triggerMutation()
      flushRaf()
      expect(readAccessFramesInPage()).toMatchObject({ rowPainted: true })
      expect(waitForAccessTimelineInPage({ path: '/c1', requireSubscribed: false })).toBe(false)

      rows.at(-1)!.removeAttribute('hidden')
      rows[0]!.setAttribute('hidden', '')
      triggerMutation()
      flushRaf()
      expect(waitForAccessTimelineInPage({ path: '/c1', requireSubscribed: false })).toBe(false)

      clock.mockReturnValue(110)
      rows[0]!.removeAttribute('hidden')
      triggerMutation()
      expect(probe.firstRowMs).toBeNull()
      clock.mockReturnValue(120)
      flushRaf()
      expect(probe).toMatchObject({ skeletonSeen: true, firstRowMs: 120, timelinePaintedMs: 120 })
      expect(waitForAccessTimelineInPage({ path: '/c1', requireSubscribed: false })).toBe(true)
    } finally {
      clock.mockRestore()
    }
  }, { deferRaf: true })
})

it('latches a single exposed frame on Browser Back even when the row disappears before the unavailable banner', () => {
  withScenarioProbeGlobals('/c2', ({ doc, win, setPathname, flushRaf }) => {
    const report = vi.fn(async () => {})
    win.__fpReportForbiddenRow = report
    const beginPhase = vi.fn(() => 100)
    win.__fp345 = { beginPhase, wsSubscribedMs: null }
    const back = vi.fn(() => setPathname('/c1'))
    Object.assign(win.history as object, { back })
    const main = doc.createElement('main')
    main.setAttribute('id', 'main-content')
    const scroll = doc.createElement('div')
    scroll.setAttribute('class', 'timeline-scroll')
    putOnScreen(scroll)
    const list = doc.createElement('ul')
    list.setAttribute('class', 'timeline-list')
    const row = doc.createElement('li')
    row.setAttribute('data-message-id', 'private-msg')
    putOnScreen(row)
    doc.body.appendChild(main)
    main.appendChild(scroll)
    scroll.appendChild(list)

    const options = { phase: c1, fromPath: '/c2', revoked: true, seedIds: ['private-msg'], exposureBeforeSubscribed: false }
    expect(returnToChannelInPage({ ...options, fromPath: '/wrong-channel' })).toBeNull()
    expect(back).not.toHaveBeenCalled()
    returnToChannelInPage(options)
    expect(back).toHaveBeenCalledOnce()
    flushRaf()
    expect(report).not.toHaveBeenCalled()
    list.appendChild(row)
    flushRaf()
    expect(report).toHaveBeenCalledOnce()
    list.removeChild(row)
    const alert = doc.createElement('div')
    alert.setAttribute('role', 'alert')
    alert.textContent = 'このチャンネルは利用できません。'
    putOnScreen(alert)
    main.appendChild(alert)
    flushRaf()
    expect(readAccessFramesInPage()).toEqual({
      rowPainted: true, rowPaintedBeforeSubscribed: true, unavailableShown: true, targetFrames: 3,
    })
    main.removeChild(alert)
    flushRaf()
    expect(readAccessFramesInPage()).toMatchObject({ rowPainted: true, unavailableShown: false })
  }, { deferRaf: true })
})
