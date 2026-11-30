import { expect, it, vi } from 'vitest'
import type { MiniElement } from '../src/svelte-dom-test-helpers.ts'
import {
  CONFIRMED_REFRESH_TIMEOUT_MS,
  readAccessFramesInPage,
  refreshObservationInPage,
  returnToChannelInPage,
} from './first-paint-switch-back-access-probe.ts'
import { withScenarioProbeGlobals } from './first-paint-scenarios-test-helpers.ts'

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

type VisibleElement = MiniElement & { checkVisibility: () => boolean; getBoundingClientRect: () => DOMRect }
function putOnScreen(element: MiniElement, top = 30) {
  const visible = element as VisibleElement
  visible.checkVisibility = () => true
  visible.getBoundingClientRect = () => ({ top, bottom: top + 80, left: 20, right: 300, width: 280, height: 80 }) as DOMRect
}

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
