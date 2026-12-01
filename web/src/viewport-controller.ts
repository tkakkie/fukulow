import { isPinnedToBottom } from './timeline-scroll'
import { bindViewportInput, type ScrollObservation } from './viewport-input'

export type ViewportTicket = Readonly<{
  element: number
  visit: symbol
  target: string
  intent: number
}>

export type ViewportRowCause =
  | { kind: 'live' }
  | { kind: 'layout' }
  | { kind: 'pending' }
  | { kind: 'send'; clientId: string; submitted: ViewportTicket; pending: boolean }

type GeometrySource = ScrollObservation | 'program'
type RowReveal = {
  mount: () => void
  find: () => HTMLElement | null | undefined
  afterUpdate: () => Promise<void>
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
  let displayed = true
  let geometricPin = true
  let jump: { ticket: ViewportTicket; ready: boolean; admission: boolean } | null = null
  let settledAdmission: ViewportTicket | null = null
  let writeToken: ViewportTicket | null = null
  let frame: { id: number } | undefined
  let pinned = true
  const listeners = new Set<() => void>()

  function snapshot(): ViewportTicket {
    return { element, visit, target, intent }
  }

  function sameViewport(ticket: ViewportTicket): boolean {
    return ticket.element === element && ticket.visit === visit && ticket.target === target
  }

  function isCurrent(ticket: ViewportTicket): boolean {
    return !!root?.isConnected && sameViewport(ticket) && ticket.intent === intent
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

  function advanceIntent(user: boolean): ViewportTicket {
    intent++
    if (user) lastUserIntent = intent
    jump = null
    settledAdmission = null
    writeToken = null
    if (frame) cancelFrame(frame.id)
    frame = undefined
    return snapshot()
  }

  function beginNavigation(): ViewportTicket {
    const ticket = advanceIntent(true)
    observe('geometry')
    return ticket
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
      if (!placement?.ready || !root?.clientHeight || !canWrite(placement.ticket)) return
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

  return {
    snapshot,
    isCurrent,
    canWrite,
    beginNavigation,
    beginLayout,
    write,
    get pinned() { return pinned },
    get placingBottom() { return jump?.ready === true },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    attach(next: HTMLElement): () => void {
      unbind?.()
      advanceIntent(false)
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
        advanceIntent(false)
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
      advanceIntent(false)
      observe('geometry')
    },
    setDisplayed(value: boolean) {
      displayed = value
      if (value) {
        observe('geometry')
        if (writeToken || jump?.ready) queueFrame()
      }
    },
    // Reserve projection pin before publication. The admission owner requests placement after layout is ready.
    claimAdmission(submitted: ViewportTicket): ViewportTicket | null {
      if (!isCurrent(submitted)) return null
      const ticket = advanceIntent(false)
      jump = { ticket, ready: false, admission: true }
      publishPin()
      return ticket
    },
    placeBottom(ticket: ViewportTicket): boolean {
      if (!isCurrent(ticket) || ticket === settledAdmission || (jump && jump.ticket !== ticket)) return false
      jump = { ticket, ready: true, admission: jump?.admission ?? false }
      publishPin()
      queueFrame()
      return true
    },
    followsBatch(causes: readonly ViewportRowCause[]): boolean {
      if (jump || !pinned) return false
      let holdAnchor = false
      for (const cause of causes) {
        if (cause.kind === 'live') return true
        if (cause.kind === 'pending') holdAnchor = true
        if (cause.kind !== 'send') continue
        const canceled = sameViewport(cause.submitted) && cause.submitted.intent < lastUserIntent
        if (!cause.pending && !canceled) return true
        holdAnchor = true
      }
      return !holdAnchor
    },
    focus,
    async reveal(ticket: ViewportTicket, row: RowReveal, takeFocus: boolean): Promise<void> {
      if (!root || !canWrite(ticket)) return
      const doc = root.ownerDocument
      const previous = doc.activeElement
      const mounted = row.find()
      if (takeFocus && mounted) {
        const bounds = mounted.getBoundingClientRect()
        const viewport = root.getBoundingClientRect()
        if (bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) {
          focus(ticket, mounted, previous)
          return
        }
      }
      row.mount()
      if (!takeFocus) { await row.afterUpdate(); return }
      await row.afterUpdate()
      if (!canWrite(ticket)) return
      await new Promise<void>(resolve => { requestFrame(() => resolve()) })
      if (!canWrite(ticket) || !keepsFocus(doc, previous)) return
      row.mount()
      await row.afterUpdate()
      const destination = row.find()
      if (destination) focus(ticket, destination, previous)
    },
  }
}

export type ViewportController = ReturnType<typeof createViewportController>
