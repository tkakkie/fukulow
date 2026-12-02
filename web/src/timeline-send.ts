import type { SendObserver, SubmitReceipt } from './send-observers'
import type { ViewportController, ViewportRowCause, ViewportSend, ViewportTicket } from './viewport-controller'

export type TimelineSearchVisit = {
  visit: symbol
  isCurrent(): boolean
  exit(): boolean
}

type Options = {
  viewport: ViewportController
  getTarget(): string
  getSearch(): TimelineSearchVisit | undefined
  afterUpdate(): Promise<void>
  onPlacement(leaveSearch: boolean): void
  hasNewer(): boolean
  loadLatest(isCurrent: () => boolean): Promise<unknown> | undefined
}

export function createTimelineSendController(options: Options) {
  const { viewport } = options
  const sends = new Map<string, { send: ViewportSend; dispose(): void }>()
  const confirmed = new Map<string, ViewportSend>()
  let ordinary = Symbol()
  let target: string | undefined
  let searchVisit: symbol | undefined
  let handoff: symbol | undefined

  function dispose() {
    viewport.disposeSends()
    for (const entry of sends.values()) entry.dispose()
    sends.clear()
    confirmed.clear()
  }

  function setScope(nextTarget: string, nextSearch = options.getSearch()?.visit) {
    if (target === nextTarget && searchVisit === nextSearch) return
    if (target === nextTarget && nextSearch === undefined && searchVisit === handoff && handoff !== undefined) {
      searchVisit = handoff = undefined
      return
    }
    dispose()
    handoff = undefined
    target = nextTarget
    searchVisit = nextSearch
    ordinary = Symbol()
    viewport.setVisit(searchVisit ?? ordinary, target)
  }

  function current(ticket: ViewportTicket) {
    return viewport.isCurrent(ticket) && options.getTarget() === ticket.target &&
      (options.getSearch()?.visit ?? ordinary) === ticket.visit &&
      options.getSearch()?.isCurrent() !== false
  }

  async function place(ticket: ViewportTicket, forceLatest = false) {
    await options.afterUpdate()
    const isCurrent = () => current(ticket)
    if (!isCurrent()) return
    if (forceLatest || options.hasNewer()) {
      await options.loadLatest(isCurrent)
      await options.afterUpdate()
    }
    if (isCurrent()) viewport.placeBottom(ticket)
  }

  function exit(search: TimelineSearchVisit, ticket: ViewportTicket): ViewportTicket | null {
    if (!current(ticket) || !search.exit()) return null
    handoff = search.visit
    return viewport.transferVisit(ticket, ordinary)
  }

  function submit(dispatch: (observe: SendObserver) => SubmitReceipt): boolean {
    const search = options.getSearch()
    setScope(options.getTarget(), search?.visit)
    const send = viewport.beginSend()
    const receipt = dispatch(delta => {
      if (delta.admission === 'closed') send.dispose()
      if (delta.admission !== 'admitted') return
      confirmed.set(delta.message_id, send)
      if (!current(send.submitted)) return
      const admitted = send.claimAdmission()
      if (!admitted) return
      if (!search) options.onPlacement(false)
      // Projection subscribers and the page that supplied proof finish in this turn.
      queueMicrotask(() => {
        const ticket = search ? exit(search, admitted) : admitted
        if (!ticket) return
        if (search) options.onPlacement(true)
        void place(ticket, Boolean(search)).catch(console.error)
      })
    })
    if (receipt.status === 'locally_rejected') {
      send.dispose()
      return false
    }
    sends.set(receipt.client_message_id, {
      send,
      dispose() {
        receipt.dispose()
        send.dispose()
      },
    })
    return true
  }

  async function latest() {
    const search = options.getSearch()
    setScope(options.getTarget(), search?.visit)
    const navigation = viewport.beginNavigation()
    const ticket = search ? exit(search, navigation) : navigation
    if (!ticket) return
    viewport.reserveBottom(ticket)
    options.onPlacement(Boolean(search))
    await place(ticket, Boolean(search))
  }

  function rowCauses(rows: readonly { id: string; messageId: string; live: boolean }[], pending: readonly string[]) {
    const causes = new Map<string, ViewportRowCause>()
    for (const id of pending) {
      const entry = sends.get(id)
      if (entry) causes.set(`pending:${id}`, { kind: 'send', send: entry.send, pending: true })
    }
    for (const row of rows) {
      const send = confirmed.get(row.messageId)
      if (send) causes.set(row.id, { kind: 'send', send, pending: false })
      else if (row.live) causes.set(row.id, { kind: 'live' })
    }
    return causes
  }

  function prune(visible: ReadonlySet<string>, messages: ReadonlySet<string>) {
    const settled = new Set(confirmed.values())
    for (const [id, entry] of sends) {
      if (visible.has(`pending:${id}`)) continue
      // On settlement the observer is already gone. The canonical row retains
      // its handle so later size changes have the same attribution.
      sends.delete(id)
      if (!settled.has(entry.send)) entry.dispose()
    }
    // Keep placement alive while a Latest read retrieves a confirmed row.
    for (const [id, send] of confirmed) {
      if (!messages.has(id) && !viewport.ownsPlacement(send)) confirmed.delete(id)
    }
  }

  return { setScope, submit, latest, rowCauses, prune, dispose }
}
