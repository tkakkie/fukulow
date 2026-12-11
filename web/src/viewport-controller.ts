import { isPinnedToBottom } from './timeline-scroll'
import { bindViewportInput, type ScrollObservation } from './viewport-input'

const sendOwner = Symbol()

export type ViewportTicket = Readonly<{
  element: number
  visit: symbol
  target: string
  intent: number
  [sendOwner]?: ViewportSend
}>

export type ViewportRowCause =
  | { kind: 'live' }
  | { kind: 'layout' }
  | { kind: 'pending' }
  | { kind: 'send'; send: ViewportSend; pending: boolean }

export type ViewportSend = {
  readonly submitted: ViewportTicket
  readonly active: boolean
  claimAdmission(): ViewportTicket | null
  dispose(): void
}

type GeometrySource = ScrollObservation | 'program'
type RowReveal = {
  mount: () => void
  find: () => HTMLElement | null | undefined
  scrollTarget?: () => HTMLElement | null | undefined
  afterUpdate: () => Promise<void>
  finish?: () => void
  align?: 'start' | 'end'
}
type ViewportOptions = {
  requestFrame?: (callback: FrameRequestCallback) => number
  cancelFrame?: (id: number) => void
  onGeometry?: (element: HTMLElement, source: GeometrySource) => void
}

export function createViewportController(options: ViewportOptions = {}) {
  const requestFrame = options.requestFrame ?? (callback => requestAnimationFrame(callback))
  const cancelFrame = options.cancelFrame ?? (id => cancelAnimationFrame(id))
  let root: HTMLElement | null = null
  let unbind: (() => void) | undefined
  let element = 0
  let visit = Symbol()
  let target = ''
  let intent = 0
  let lastUserIntent = 0
  let sendScope = Symbol()
  let displayed = true
  let geometricPin = true
  let jump: { ticket: ViewportTicket; ready: boolean; admission: boolean; follows?: () => boolean; liveFollow?: boolean } | null = null
  let settledAdmission: ViewportTicket | null = null
  let writeToken: ViewportTicket | null = null
  let deferredLayout: { ticket: ViewportTicket; commit: () => void } | null = null
  let frame: { id: number } | undefined
  let revealing: ViewportTicket | null = null
  const revealFrames = new Map<number, { ticket: ViewportTicket; resolve: () => void }>()
  let pinned = true
  const listeners = new Set<() => void>()

  function snapshot(): ViewportTicket {
    return { element, visit, target, intent }
  }

  function sameViewport(ticket: ViewportTicket): boolean {
    return ticket.element === element && ticket.visit === visit && ticket.target === target
  }

  function isCurrent(ticket: ViewportTicket): boolean {
    return !!root?.isConnected && sameViewport(ticket) && ticket.intent === intent && ticket[sendOwner]?.active !== false
  }

  function publishPin(): void {
    const next = jump !== null || geometricPin
    if (pinned === next) return
    pinned = next
    listeners.forEach(listener => listener())
  }

  function observe(source: GeometrySource): void {
    const owner = root
    if (!owner) return
    geometricPin = isPinnedToBottom(owner)
    publishPin()
    if (root === owner) options.onGeometry?.(owner, source)
  }

  function clearFrame(): void {
    if (frame) cancelFrame(frame.id)
    frame = undefined
  }

  function cancelReveals(send?: ViewportSend): void {
    for (const [id, pending] of revealFrames) {
      if (send && pending.ticket[sendOwner] !== send) continue
      cancelFrame(id)
      revealFrames.delete(id)
      pending.resolve()
    }
  }

  function advanceIntent(user: boolean): ViewportTicket {
    intent++
    if (user) lastUserIntent = intent
    jump = null
    settledAdmission = null
    writeToken = null
    deferredLayout = null
    clearFrame()
    cancelReveals()
    return snapshot()
  }

  function retireSendScope(): void {
    sendScope = Symbol()
    advanceIntent(false)
  }

  function restoreGeometricPin(): void {
    geometricPin = !root || isPinnedToBottom(root)
    publishPin()
  }

  function beginSend(): ViewportSend {
    const submitted = snapshot()
    const scope = sendScope
    let disposed = false
    const send: ViewportSend = {
      submitted,
      get active() { return !disposed && scope === sendScope },
      // Reserve projection pin before publication. The admission owner requests placement after layout is ready.
      claimAdmission() {
        if (!send.active || !isCurrent(submitted)) return null
        const ticket: ViewportTicket = { ...advanceIntent(false), [sendOwner]: send }
        jump = { ticket, ready: false, admission: true }
        publishPin()
        return isCurrent(ticket) ? ticket : null
      },
      dispose() {
        if (!send.active) return
        disposed = true
        if (jump?.ticket[sendOwner] === send || (jump?.follows && !jump.follows())) {
          if (!jump.liveFollow) {
            advanceIntent(false)
            restoreGeometricPin()
            return
          }
          jump = { ticket: snapshot(), ready: true, admission: false }
          queueFrame()
        }
        if (settledAdmission?.[sendOwner] === send) settledAdmission = null
        if (writeToken?.[sendOwner] === send) {
          writeToken = null
          if (!jump?.ready) clearFrame()
        }
        cancelReveals(send)
      },
    }
    return send
  }

  function beginNavigation(): ViewportTicket {
    const ticket = advanceIntent(true)
    observe('geometry')
    return ticket
  }

  function cancelNavigation(ticket: ViewportTicket): void {
    if (!isCurrent(ticket)) return
    advanceIntent(false)
  }

  function canWrite(ticket: ViewportTicket): boolean {
    return isCurrent(ticket) && displayed
  }

  function queueFrame(): void {
    if (frame !== undefined || !displayed) return
    const request = { id: 0 }
    frame = request
    request.id = requestFrame(() => {
      if (frame !== request) return
      frame = undefined
      if (!displayed) return
      const token = writeToken
      if (token && isCurrent(token)) {
        observe('program')
        if (writeToken === token) writeToken = null
      }
      const placement = jump
      if (!placement?.ready || !root || !canWrite(placement.ticket)) return
      if (!root.clientHeight && root.scrollHeight > 0) return
      if (placement.follows && !placement.follows()) {
        jump = null
        observe('program')
        return
      }
      const bottom = root.scrollHeight - root.clientHeight
      // Scroll metrics are rounded independently by the browser.
      if (bottom - root.scrollTop <= 1) {
        jump = null
        if (placement.admission) settledAdmission = placement.ticket
        observe('program')
      } else {
        write(placement.ticket, bottom)
      }
    })
  }

  function beginLayout(ticket: ViewportTicket): boolean {
    if (!isCurrent(ticket)) return false
    // Use a distinct token for every batch even if the generations have stayed the same.
    writeToken = { ...ticket }
    queueFrame()
    return true
  }

  function write(ticket: ViewportTicket, top: number): boolean {
    if (!root || !canWrite(ticket)) return false
    beginLayout(ticket)
    root.scrollTo({ top, behavior: 'instant' })
    return true
  }

  function keepsFocus(doc: Document, previous: Element | null, restoring = false): boolean {
    const active = doc.activeElement
    const atDocument = active === doc.body || active === doc.documentElement
    return restoring ? atDocument : active === previous || (atDocument && previous?.isConnected === false)
  }

  function focus(ticket: ViewportTicket, node: HTMLElement, previous: Element | null, restoring = false): boolean {
    if (!root || !canWrite(ticket) || !node.isConnected || !root.contains(node) || node.closest('[inert]')) return false
    if (!keepsFocus(node.ownerDocument, previous, restoring)) return false
    node.focus({ preventScroll: true })
    return true
  }

  function batchAllowsFollow(causes: readonly ViewportRowCause[]): boolean {
    let holdAnchor = false
    for (const cause of causes) {
      if (cause.kind === 'live') return true
      if (cause.kind === 'pending') holdAnchor = true
      if (cause.kind !== 'send') continue
      const { active, submitted } = cause.send
      const canceled = !active || (sameViewport(submitted) && submitted.intent < lastUserIntent)
      if (!cause.pending && !canceled) return true
      holdAnchor = true
    }
    return !holdAnchor
  }

  function followsBatch(causes: readonly ViewportRowCause[]): boolean {
    return !jump && pinned && batchAllowsFollow(causes)
  }

  function placeBottom(ticket: ViewportTicket, follows?: () => boolean): boolean {
    if (!isCurrent(ticket) || ticket === settledAdmission || (jump && jump.ticket !== ticket) || (follows && !follows())) return false
    jump = { ticket, ready: true, admission: jump?.admission ?? false, follows, liveFollow: jump?.liveFollow }
    publishPin()
    queueFrame()
    return true
  }

  return {
    snapshot,
    isCurrent,
    canWrite,
    beginNavigation,
    cancelNavigation,
    beginLayout,
    write,
    placeFirstUnread(ticket: ViewportTicket, top: number): boolean {
      if (!write(ticket, top)) return false
      // Initial row measurement can queue a bottom placement before the Unread marker is placed.
      if (!jump?.admission) jump = null
      restoreGeometricPin()
      return true
    },
    get pinned() { return pinned },
    get displayed() { return displayed },
    get placingBottom() { return jump?.ready === true },
    get revealing() { return revealing !== null && isCurrent(revealing) },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    attach(next: HTMLElement): () => void {
      unbind?.()
      retireSendScope()
      const generation = ++element
      root = next
      unbind = bindViewportInput(next, beginNavigation, source => {
        observe(source === 'scrollbar' ? source : writeToken ? 'program' : 'geometry')
      })
      observe('geometry')
      return () => {
        if (element !== generation) return
        unbind?.()
        unbind = undefined
        retireSendScope()
        element++
        root = null
        geometricPin = true
        publishPin()
      }
    },
    setVisit(nextVisit: symbol, nextTarget: string) {
      if (nextVisit === visit && nextTarget === target) return
      visit = nextVisit
      target = nextTarget
      retireSendScope()
      observe('geometry')
    },
    setDisplayed(value: boolean) {
      displayed = value
      if (value) {
        const pending = deferredLayout
        deferredLayout = null
        if (pending && isCurrent(pending.ticket)) pending.commit()
        observe('geometry')
        if (writeToken || jump?.ready) queueFrame()
      }
    },
    deferLayoutWhileHidden(ticket: ViewportTicket, commit: () => void): boolean {
      if (displayed || !isCurrent(ticket)) return false
      deferredLayout = { ticket, commit }
      return true
    },
    // Capture before submit dispatch and retain through placement and row attribution.
    // On consumer disposal, release the handle alongside SubmitReceipt.dispose(), even after timeout.
    beginSend,
    // Retire this viewport's sends and queued work synchronously alongside Channel unwatch.
    // Slice 3 calls this on each affected viewport. Observer disposal is silent.
    disposeSends() {
      retireSendScope()
      restoreGeometricPin()
    },
    transferVisit(ticket: ViewportTicket, nextVisit: symbol): ViewportTicket | null {
      if (!isCurrent(ticket)) return null
      const admission = jump?.ticket === ticket && jump.admission
      visit = nextVisit
      const next = { ...advanceIntent(false), [sendOwner]: ticket[sendOwner] }
      if (admission) jump = { ticket: next, ready: false, admission: true }
      publishPin()
      return next
    },
    reserveBottom(ticket: ViewportTicket) {
      if (!isCurrent(ticket)) return
      jump = { ticket, ready: false, admission: false }
      publishPin()
    },
    ownsPlacement(send: ViewportSend) { return jump?.ticket[sendOwner] === send },
    placeBottom,
    followsBatch,
    planBatchFollow(causes: readonly ViewportRowCause[]): ((ticket: ViewportTicket) => boolean) | undefined {
      // Capture the pin before render, excluding any temporary pin from a queued placement.
      const liveFollow = geometricPin && causes.some(cause => cause.kind === 'live')
      const follows = followsBatch(causes) ? () => batchAllowsFollow(causes) : undefined
      if (!liveFollow && !follows) return
      return ticket => {
        if (!isCurrent(ticket)) return false
        if (jump) {
          if (liveFollow) jump.liveFollow = true
          return false
        }
        return placeBottom(ticket, liveFollow ? undefined : follows)
      }
    },
    focus,
    async reveal(ticket: ViewportTicket, row: RowReveal, takeFocus: boolean): Promise<void> {
      if (!root || !canWrite(ticket)) return
      const doc = root.ownerDocument
      const previous = doc.activeElement
      const mounted = row.find()
      if (takeFocus && mounted && !row.scrollTarget) {
        const bounds = mounted.getBoundingClientRect()
        const viewport = root.getBoundingClientRect()
        if (bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) {
          focus(ticket, mounted, previous)
          return
        }
      }
      revealing = ticket
      try {
        row.mount()
        await row.afterUpdate()
        if (!canWrite(ticket)) return
        let destination: HTMLElement | null | undefined
        // Mounting and measuring the range can change spacer heights around
        // the destination. Keep the same ticket through the correction frames.
        for (let pass = 0; pass < 3; pass++) {
          await new Promise<void>(resolve => {
            const id = requestFrame(() => {
              revealFrames.delete(id)
              resolve()
            })
            revealFrames.set(id, { ticket, resolve })
          })
          if (!root || !canWrite(ticket) || (takeFocus && !keepsFocus(doc, previous))) return
          destination = row.find()
          if (!destination) return
          const anchorEl = row.scrollTarget?.() ?? destination
          const bounds = anchorEl.getBoundingClientRect(), owner = root.getBoundingClientRect()
          const offset = row.align === 'end' ? bounds.bottom - owner.bottom : bounds.top - owner.top
          const top = Math.max(0, Math.min(root.scrollHeight - root.clientHeight, root.scrollTop + offset))
          if (Math.abs(top - root.scrollTop) <= 1) break
          write(ticket, top)
        }
        if (takeFocus && destination) focus(ticket, destination, previous)
      } finally {
        if (revealing === ticket) revealing = null
        row.finish?.()
      }
    },
  }
}

export type ViewportController = ReturnType<typeof createViewportController>
