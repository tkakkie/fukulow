import { describe, expect, it, vi } from 'vitest'
import {
  createFirstUnreadJumpController,
  measureFirstUnreadDirection,
  resolveFirstUnreadTarget,
  type FirstUnreadAnchor,
  type FirstUnreadRow,
} from './first-unread-jump'
import { createViewportController } from './viewport-controller'
import { buildPaletteItems } from './command-palette'
import { getShortcutsForScope, SHORTCUTS } from './keymap'
import { formatShortcut, getShortcutGroups } from './keymap-format'
import { matchComposerShortcut, matchGlobalShortcut, matchMessageRowShortcut, matchesShortcut } from './keymap-match'
import { buildCommandSnapshot, buildWorkspacePaletteItems, dispatchWorkspacePaletteCommand } from './workspace-commands'

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function fakeScrollContainer(rect: { top: number; bottom: number; height: number; width: number }, rowRects: Record<string, { top: number; bottom: number }>) {
  return {
    isConnected: true,
    ownerDocument: { defaultView: null },
    scrollTop: 0,
    scrollHeight: 1000,
    clientHeight: rect.height,
    getBoundingClientRect: () => ({
      top: rect.top,
      bottom: rect.bottom,
      left: 0,
      right: rect.width,
      width: rect.width,
      height: rect.height,
    }),
    querySelector: (selector: string) => {
      const match = selector.match(/data-message-id="([^"]+)"/)
      if (!match) return null
      const r = rowRects[match[1]]
      if (!r) return null
      return {
        getBoundingClientRect: () => ({
          top: r.top,
          bottom: r.bottom,
          left: 0,
          right: rect.width,
          width: rect.width,
          height: r.bottom - r.top,
        }),
      }
    },
    scrollTo: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  } as unknown as HTMLElement
}

describe('resolveFirstUnreadTarget (#1586)', () => {
  const anchor: FirstUnreadAnchor = { id: 'm5', createdSeq: 5, boundary: 4 }

  it('targets the original unread row when retained and not deleted', () => {
    const rows: FirstUnreadRow[] = [
      { id: 'm4', created_seq: 4 },
      { id: 'm5', created_seq: 5 },
      { id: 'm6', created_seq: 6 },
    ]
    expect(resolveFirstUnreadTarget({ active: true, anchor, rows, hasOlder: false })).toEqual({
      status: 'retained',
      messageId: 'm5',
      createdSeq: 5,
    })
  })

  it('returns none when inactive or anchor is null', () => {
    const rows: FirstUnreadRow[] = [{ id: 'm5', created_seq: 5 }]
    expect(resolveFirstUnreadTarget({ active: false, anchor, rows, hasOlder: false })).toEqual({ status: 'none' })
    expect(resolveFirstUnreadTarget({ active: true, anchor: null, rows, hasOlder: false })).toEqual({ status: 'none' })
  })

  it('falls through to the next remaining confirmed row when target is a tombstone', () => {
    const rows: FirstUnreadRow[] = [
      { id: 'm4', created_seq: 4 },
      { id: 'm5', created_seq: 5, deleted: true },
      { id: 'm6', created_seq: 6 },
    ]
    expect(resolveFirstUnreadTarget({ active: true, anchor, rows, hasOlder: true })).toEqual({
      status: 'retained',
      messageId: 'm6',
      createdSeq: 6,
    })
  })

  it('falls through to the next remaining confirmed row when target was removed or moved out of scope', () => {
    const rows: FirstUnreadRow[] = [
      { id: 'm4', created_seq: 4 },
      { id: 'm6', created_seq: 6 },
    ]
    expect(resolveFirstUnreadTarget({ active: true, anchor, rows, hasOlder: true })).toEqual({
      status: 'retained',
      messageId: 'm6',
      createdSeq: 6,
    })
  })

  it('returns none when target was deleted/moved and no remaining confirmed rows exist after marker boundary', () => {
    const rows: FirstUnreadRow[] = [
      { id: 'm3', created_seq: 3 },
      { id: 'm4', created_seq: 4 },
      { id: 'm5', created_seq: 5, deleted: true },
    ]
    expect(resolveFirstUnreadTarget({ active: true, anchor, rows, hasOlder: false })).toEqual({ status: 'none' })
    expect(
      resolveFirstUnreadTarget({
        active: true,
        anchor,
        rows: [{ id: 'm4', created_seq: 4 }],
        hasOlder: false,
      }),
    ).toEqual({ status: 'none' })
  })

  it('reports evicted when target is absent, hasOlder is true, and retained rows are newer than the anchor', () => {
    const rows: FirstUnreadRow[] = [
      { id: 'm10', created_seq: 10 },
      { id: 'm11', created_seq: 11 },
    ]
    expect(resolveFirstUnreadTarget({ active: true, anchor, rows, hasOlder: true })).toEqual({
      status: 'evicted',
      direction: 'up',
    })
  })

  it('resolves the retained successor without eviction when the oldest retained row is deleted while hasOlder is true', () => {
    const rows: FirstUnreadRow[] = [
      { id: 'm6', created_seq: 6 },
      { id: 'm7', created_seq: 7 },
    ]
    expect(
      resolveFirstUnreadTarget({ active: true, anchor, rows, hasOlder: true, retainedFloor: 5 }),
    ).toEqual({
      status: 'retained',
      messageId: 'm6',
      createdSeq: 6,
    })
  })
})

describe('measureFirstUnreadDirection (#1586)', () => {
  const retained = { status: 'retained', messageId: 'm5', createdSeq: 5 } as const

  it('reports up when mounted row is above viewport, down when below, and null when intersecting', () => {
    const above = fakeScrollContainer({ top: 100, bottom: 500, height: 400, width: 320 }, { m5: { top: 20, bottom: 100 } })
    expect(measureFirstUnreadDirection(above, retained, ['m5'], ['m5'])).toBe('up')

    const below = fakeScrollContainer({ top: 100, bottom: 500, height: 400, width: 320 }, { m5: { top: 500, bottom: 560 } })
    expect(measureFirstUnreadDirection(below, retained, ['m5'], ['m5'])).toBe('down')

    const inView = fakeScrollContainer({ top: 100, bottom: 500, height: 400, width: 320 }, { m5: { top: 100, bottom: 160 } })
    expect(measureFirstUnreadDirection(inView, retained, ['m5'], ['m5'])).toBeNull()
  })

  it('uses virtualized row order when target is retained but not mounted', () => {
    const container = fakeScrollContainer({ top: 0, bottom: 400, height: 400, width: 320 }, {})
    const all = ['m1', 'm2', 'm3', 'm4', 'm5', 'm6', 'm7']
    expect(measureFirstUnreadDirection(container, retained, all, ['m6', 'm7'])).toBe('up')
    expect(measureFirstUnreadDirection(container, retained, all, ['m1', 'm2'])).toBe('down')
  })

  it('reports up for evicted targets and null for none or zero-height containers', () => {
    expect(measureFirstUnreadDirection(null, { status: 'evicted', direction: 'up' }, [], [])).toBe('up')
    expect(measureFirstUnreadDirection(null, { status: 'none' }, [], [])).toBeNull()
    const hidden = fakeScrollContainer({ top: 0, bottom: 0, height: 0, width: 0 }, { m5: { top: -50, bottom: -10 } })
    expect(measureFirstUnreadDirection(hidden, retained, ['m5'], ['m5'])).toBeNull()
  })
})

describe('createFirstUnreadJumpController: paging, failure and stale safety (#1586)', () => {
  function setupController(overrides: {
    rows?: FirstUnreadRow[]
    hasOlder?: boolean
    hasOlderError?: boolean
    loadOlder?: () => Promise<unknown>
    reveal?: () => Promise<void>
    rowRects?: Record<string, { top: number; bottom: number }>
  } = {}) {
    const viewport = createViewportController({
      requestFrame: (cb) => setTimeout(() => cb(0), 0) as unknown as number,
      cancelFrame: (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    })
    let rows: FirstUnreadRow[] = overrides.rows ?? [
      { id: 'm10', created_seq: 10 },
      { id: 'm11', created_seq: 11 },
    ]
    let hasOlder = overrides.hasOlder ?? true
    let hasOlderError = overrides.hasOlderError ?? false
    let active = true
    let visitKey: string | symbol | null = Symbol('visit-1')
    let anchor: FirstUnreadAnchor | null = { id: 'm5', createdSeq: 5, boundary: 4 }
    let rowRects = overrides.rowRects ?? { m5: { top: -100, bottom: -40 } }
    const container = fakeScrollContainer({ top: 0, bottom: 400, height: 400, width: 320 }, rowRects)
    viewport.attach(container)

    const reveal = vi.fn(
      overrides.reveal ??
        (async () => {
          rowRects.m5 = { top: 0, bottom: 60 }
        }),
    )
    const setActiveRowId = vi.fn()
    const captureAnchor = vi.fn()
    const loadOlder = overrides.loadOlder ?? vi.fn(async () => {})

    const controller = createFirstUnreadJumpController({
      viewport,
      getVisitKey: () => visitKey,
      isActive: () => active,
      getAnchor: () => anchor,
      getRows: () => rows,
      getAllRowIds: () => rows.map((r) => r.id),
      getMountedIds: () => rows.map((r) => r.id),
      getScrollEl: () => container,
      getRowWindow: () => ({ reveal }),
      hasOlder: () => hasOlder,
      hasOlderError: () => hasOlderError,
      captureAnchor,
      loadOlder,
      setActiveRowId,
      afterUpdate: async () => {},
    })

    return {
      controller,
      viewport,
      reveal,
      setActiveRowId,
      captureAnchor,
      loadOlder,
      setRows: (next: FirstUnreadRow[]) => { rows = next },
      setHasOlder: (next: boolean) => { hasOlder = next },
      setHasOlderError: (next: boolean) => { hasOlderError = next },
      setActive: (next: boolean) => { active = next },
      setVisitKey: (next: string | symbol | null) => { visitKey = next },
      setAnchor: (next: FirstUnreadAnchor | null) => { anchor = next },
      setRowRect: (id: string, rect: { top: number; bottom: number }) => { rowRects[id] = rect },
    }
  }

  it('pages older history for an evicted target, reveals with marker alignment, focuses it, and hides button', async () => {
    let page = 0
    const ctx = setupController({
      loadOlder: async () => {
        page++
        if (page === 1) {
          ctx.setRows([
            { id: 'm7', created_seq: 7 },
            { id: 'm8', created_seq: 8 },
            { id: 'm10', created_seq: 10 },
          ])
        } else {
          ctx.setRows([
            { id: 'm4', created_seq: 4 },
            { id: 'm5', created_seq: 5 },
            { id: 'm7', created_seq: 7 },
            { id: 'm10', created_seq: 10 },
          ])
          ctx.setHasOlder(false)
        }
      },
    })

    expect(ctx.controller.refresh().direction).toBe('up')
    const ok = await ctx.controller.jump()
    expect(ok).toBe(true)
    expect(page).toBe(2)
    expect(ctx.captureAnchor).toHaveBeenCalledTimes(2)
    expect(ctx.setActiveRowId).toHaveBeenCalledWith('m5')
    expect(ctx.reveal).toHaveBeenCalledWith('m5', true, 'marker', expect.any(Object))
    expect(ctx.controller.get().direction).toBeNull()
  })

  it('falls through to next remaining row if evicted target was deleted/moved, or hides if none remain', async () => {
    // 1. Deleted/moved with remaining row m6
    const ctx1 = setupController({
      loadOlder: async () => {
        ctx1.setRows([
          { id: 'm4', created_seq: 4 },
          { id: 'm6', created_seq: 6 },
        ])
        ctx1.setHasOlder(false)
        ctx1.setRowRect('m6', { top: 0, bottom: 50 })
      },
    })
    expect(await ctx1.controller.jump()).toBe(true)
    expect(ctx1.setActiveRowId).toHaveBeenCalledWith('m6')
    expect(ctx1.reveal).toHaveBeenCalledWith('m6', true, 'marker', expect.any(Object))

    // 2. Deleted/moved with no remaining row after boundary
    const ctx2 = setupController({
      loadOlder: async () => {
        ctx2.setRows([{ id: 'm4', created_seq: 4 }])
        ctx2.setHasOlder(false)
      },
    })
    expect(await ctx2.controller.jump()).toBe(false)
    expect(ctx2.setActiveRowId).not.toHaveBeenCalled()
    expect(ctx2.reveal).not.toHaveBeenCalled()
    expect(ctx2.controller.get().direction).toBeNull()
  })

  it('keeps scroll, focus and button on older-page fetch failure, and allows retry', async () => {
    let attempts = 0
    const ctx = setupController({
      loadOlder: async () => {
        attempts++
        if (attempts === 1) {
          ctx.setHasOlderError(true)
          return
        }
        ctx.setHasOlderError(false)
        ctx.setRows([{ id: 'm5', created_seq: 5 }])
        ctx.setHasOlder(false)
      },
    })

    expect(ctx.controller.refresh().direction).toBe('up')
    expect(await ctx.controller.jump()).toBe(false)
    expect(ctx.setActiveRowId).not.toHaveBeenCalled()
    expect(ctx.reveal).not.toHaveBeenCalled()
    expect(ctx.controller.get().direction).toBe('up')

    // Retry succeeds
    expect(await ctx.controller.jump()).toBe(true)
    expect(ctx.setActiveRowId).toHaveBeenCalledWith('m5')
    expect(ctx.reveal).toHaveBeenCalledWith('m5', true, 'marker', expect.any(Object))
  })

  it('cancels stale activation on view change, scope change, newer activation, access loss, and visit end', async () => {
    vi.useFakeTimers()
    try {
      // 1. View / scope change while page fetch is pending
      const fetch1 = deferred<void>()
      const ctx1 = setupController({ loadOlder: () => fetch1.promise })
      const p1 = ctx1.controller.jump()
      ctx1.setVisitKey(Symbol('visit-2'))
      ctx1.controller.refresh()
      ctx1.setRows([{ id: 'm5', created_seq: 5 }])
      ctx1.setHasOlder(false)
      fetch1.resolve()
      expect(await p1).toBe(false)
      expect(ctx1.setActiveRowId).not.toHaveBeenCalled()
      expect(ctx1.reveal).not.toHaveBeenCalled()

      // 2. Newer activation joins an earlier pending fetch instead of starting a duplicate or dropping both
      const fetchA = deferred<void>()
      let callCount = 0
      const ctx2 = setupController({
        loadOlder: () => {
          callCount++
          return fetchA.promise
        },
      })
      const first = ctx2.controller.jump()
      const second = ctx2.controller.jump()
      expect(callCount).toBe(1)
      ctx2.setRows([{ id: 'm5', created_seq: 5 }])
      ctx2.setHasOlder(false)
      fetchA.resolve()
      expect(await first).toBe(false)
      expect(await second).toBe(true)
      expect(ctx2.reveal).toHaveBeenCalledTimes(1)

      // 3. Visit end / destroy while mount/reveal is pending
      const mountPending = deferred<void>()
      const ctx3 = setupController({
        rows: [{ id: 'm5', created_seq: 5 }],
        hasOlder: false,
        reveal: () => mountPending.promise,
      })
      const p3 = ctx3.controller.jump()
      await Promise.resolve()
      ctx3.controller.destroy()
      mountPending.resolve()
      expect(await p3).toBe(false)

      // 4. Access lost during pending fetch
      const fetchLost = deferred<void>()
      const ctx4 = setupController({ loadOlder: () => fetchLost.promise })
      const p4 = ctx4.controller.jump()
      ctx4.setActive(false)
      ctx4.controller.refresh()
      ctx4.setRows([{ id: 'm5', created_seq: 5 }])
      fetchLost.resolve()
      expect(await p4).toBe(false)
      expect(ctx4.reveal).not.toHaveBeenCalled()
      expect(ctx4.controller.get().direction).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('ending the unread visit during reveal invalidates the viewport ticket so queued frames never scroll or focus', async () => {
    let nextFrameId = 1
    const frames = new Map<number, FrameRequestCallback>()
    const cancelledFrames: number[] = []
    const viewport = createViewportController({
      requestFrame: (cb) => {
        const id = nextFrameId++
        frames.set(id, cb)
        return id
      },
      cancelFrame: (id) => {
        cancelledFrames.push(id)
        frames.delete(id)
      },
    })

    const doc = { activeElement: null as unknown, body: {}, documentElement: {} }
    doc.activeElement = doc.body
    const rowFocus = vi.fn(() => {
      doc.activeElement = rowNode
    })
    const rowNode = {
      isConnected: true,
      ownerDocument: doc,
      closest: () => null,
      focus: rowFocus,
      getBoundingClientRect: () => ({ top: -120, bottom: -60, left: 0, right: 320, width: 320, height: 60 }),
    } as unknown as HTMLElement
    const scrollTo = vi.fn((opts?: ScrollToOptions) => {
      if (opts?.top !== undefined) container.scrollTop = opts.top
    })
    const container = {
      isConnected: true,
      ownerDocument: doc,
      scrollTop: 240,
      scrollHeight: 1000,
      clientHeight: 400,
      contains: (node: unknown) => node === rowNode,
      getBoundingClientRect: () => ({ top: 0, bottom: 400, left: 0, right: 320, width: 320, height: 400 }),
      querySelector: () => rowNode,
      scrollTo,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    } as unknown as HTMLElement
    viewport.attach(container)

    let active = true
    const visitKey = Symbol('visit-1')
    const rows: FirstUnreadRow[] = [{ id: 'm5', created_seq: 5 }]
    const controller = createFirstUnreadJumpController({
      viewport,
      getVisitKey: () => visitKey,
      isActive: () => active,
      getAnchor: () => ({ id: 'm5', createdSeq: 5, boundary: 4 }),
      getRows: () => rows,
      getAllRowIds: () => ['m5'],
      getMountedIds: () => ['m5'],
      getScrollEl: () => container,
      getRowWindow: () => ({
        reveal: (_id, focus, _align, ticket) =>
          viewport.reveal(
            ticket ?? viewport.beginNavigation(),
            {
              mount: () => {},
              find: () => rowNode,
              scrollTarget: () => rowNode,
              afterUpdate: async () => {},
              align: 'start',
            },
            Boolean(focus),
          ),
      }),
      hasOlder: () => false,
      hasOlderError: () => false,
      captureAnchor: vi.fn(),
      loadOlder: vi.fn(async () => {}),
      setActiveRowId: vi.fn(),
      afterUpdate: async () => {},
    })

    const jumpPromise = controller.jump()
    await Promise.resolve()
    await Promise.resolve()
    expect(frames.size).toBe(1)

    // Snapshot the queued callback before cancellation so we also prove even a late frame write is blocked.
    const queuedCallbacks = [...frames.values()]
    active = false
    controller.refresh()

    expect(cancelledFrames.length).toBeGreaterThan(0)
    expect(frames.size).toBe(0)
    for (const cb of queuedCallbacks) cb(16)

    expect(await jumpPromise).toBe(false)
    expect(scrollTo).not.toHaveBeenCalled()
    expect(rowFocus).not.toHaveBeenCalled()
    expect(container.scrollTop).toBe(240)
  })

  it('reveals a retained successor without fetching when the oldest retained row was deleted', async () => {
    const loadOlder = vi.fn(async () => {})
    const reveal = vi.fn(async () => {})
    const viewport = createViewportController({
      requestFrame: (cb) => setTimeout(() => cb(0), 0) as unknown as number,
      cancelFrame: (id) => clearTimeout(id as unknown as ReturnType<typeof setTimeout>),
    })
    const container = fakeScrollContainer({ top: 0, bottom: 400, height: 400, width: 320 }, {
      m6: { top: -80, bottom: -20 },
    })
    viewport.attach(container)

    const controller = createFirstUnreadJumpController({
      viewport,
      getVisitKey: () => Symbol.for('visit-deleted-oldest'),
      isActive: () => true,
      getAnchor: () => ({ id: 'm5', createdSeq: 5, boundary: 4 }),
      getRows: () => [
        { id: 'm6', created_seq: 6 },
        { id: 'm7', created_seq: 7 },
      ],
      getRetainedFloor: () => 5,
      getAllRowIds: () => ['m6', 'm7'],
      getMountedIds: () => ['m6', 'm7'],
      getScrollEl: () => container,
      getRowWindow: () => ({ reveal }),
      hasOlder: () => true,
      hasOlderError: () => false,
      captureAnchor: vi.fn(),
      loadOlder,
      setActiveRowId: vi.fn(),
      afterUpdate: async () => {},
    })

    expect(controller.refresh()).toMatchObject({
      direction: 'up',
      targetMessageId: 'm6',
      target: { status: 'retained', messageId: 'm6', createdSeq: 6 },
    })
    expect(await controller.jump()).toBe(true)
    expect(loadOlder).not.toHaveBeenCalled()
    expect(reveal).toHaveBeenCalledWith('m6', true, 'marker', expect.any(Object))
  })
})

describe('keymap, shortcut list and command palette for 最初の未読へ移動 (#1586)', () => {
  it('lists 最初の未読へ移動 in ⌘/ with no keyboard shortcut and matches no key event', () => {
    const entry = SHORTCUTS.find((s) => s.id === 'jump-first-unread')
    expect(entry).toBeDefined()
    expect(entry?.label).toBe('最初の未読へ移動')
    expect(entry?.chords).toEqual([])
    expect(entry?.scopes).toEqual([])
    expect(formatShortcut('jump-first-unread', 'mac')).toBe('')
    expect(formatShortcut('jump-first-unread', 'other')).toBe('')

    const groups = getShortcutGroups('mac')
    const listed = groups.flatMap((g) => g.items).find((i) => i.id === 'jump-first-unread')
    expect(listed).toMatchObject({ id: 'jump-first-unread', label: '最初の未読へ移動', keys: '' })

    expect(getShortcutsForScope('global').some((s) => (s.id as string) === 'jump-first-unread')).toBe(false)
    expect(getShortcutsForScope('message-row').some((s) => (s.id as string) === 'jump-first-unread')).toBe(false)
    expect(getShortcutsForScope('composer').some((s) => (s.id as string) === 'jump-first-unread')).toBe(false)
    expect(matchesShortcut('jump-first-unread', { key: 'u', metaKey: true }, 'mac')).toBe(false)
    expect(matchGlobalShortcut({ key: 'u', metaKey: true }, 'mac')).toBeNull()
    expect(matchMessageRowShortcut({ key: 'u' })).toBeNull()
    expect(matchComposerShortcut({ key: 'u' }, true)).toBeNull()
  })

  it('exposes 最初の未読へ移動 in the command palette only when available, without a shortcut hint', () => {
    const available = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
        jumpFirstUnread: true,
      },
      platform: 'mac',
    })
    const item = available.find((i) => i.id === 'action:jump-first-unread')
    expect(item).toMatchObject({
      group: 'action',
      label: '最初の未読へ移動',
      command: { kind: 'jump-first-unread' },
    })
    expect(item?.shortcut).toBeUndefined()

    const unavailable = buildPaletteItems({
      channels: [],
      topics: [],
      panelOpen: false,
      availability: {
        togglePanel: false,
        navPrev: false,
        navNext: false,
        navPrevUnread: false,
        navNextUnread: false,
        jumpFirstUnread: false,
      },
      platform: 'mac',
    })
    expect(unavailable.some((i) => i.id === 'action:jump-first-unread')).toBe(false)

    // Workspace command dispatch
    const snapshot = buildCommandSnapshot({
      organizationUnavailable: false,
      routeChannelId: 'c1',
      selectedId: 'c1',
      routeTopicId: null,
      channels: [{ id: 'c1', name: 'general' }],
      collapsedSections: {},
      canTogglePanel: false,
      canJumpFirstUnread: true,
      panelOpen: false,
      platform: 'mac',
    })
    expect(buildWorkspacePaletteItems(snapshot).some((i) => i.label === '最初の未読へ移動')).toBe(true)

    const jumpFirstUnread = vi.fn()
    const closePalette = vi.fn()
    const dispatched = dispatchWorkspacePaletteCommand({ kind: 'jump-first-unread' }, snapshot, {
      openPalette: () => {},
      closePalette,
      openShortcuts: () => {},
      jumpFirstUnread,
      togglePanel: () => {},
      closePanel: () => {},
      closeDrawer: () => {},
      closeSearch: () => {},
      focusComposer: () => {},
      selectChannel: () => {},
      selectTopic: () => {},
    })
    expect(dispatched).toBe(true)
    expect(closePalette).toHaveBeenCalledTimes(1)
    expect(jumpFirstUnread).toHaveBeenCalledTimes(1)
  })
})
