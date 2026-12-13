import { completeCountFields } from './unread-counts'
import { createActivityTarget, type Activity, type ActivityTarget, type Invalidation } from './activity'
import * as api from './api'
import { createDmList, DmFenceDecision as Decision, type DmInput, type DmRequest } from './dm-list'

export type DmsApi = {
  list(query: api.DmListQuery, signal: AbortSignal): Promise<api.Result<api.DmList>>
  changes(query: api.DmChangesQuery, signal: AbortSignal): Promise<api.Result<api.DmChanges>>
  open(body: api.OpenDmRequest, signal: AbortSignal): Promise<api.Result<api.Dm>>
}
export const dmsApi = (org: string): DmsApi => ({
  list: (query, signal) => api.listDms(org, query, undefined, signal),
  changes: (query, signal) => api.listDmChanges(org, query, undefined, signal),
  open: (body, signal) => api.openDm(org, body, undefined, signal),
})
const terminal = (r: api.Result<unknown>) => !r.ok && r.kind === 'http' && (api.isSessionEnded(r) || api.isOrganizationUnavailable(r))
const retryable = (r: Exclude<api.Result<unknown>, { ok: true }>) => r.kind === 'network' || r.status === 429 || r.status >= 500
// Fake clocks can fire fractional timer delays without rounding Date.now() to milliseconds.
const nowMs = () => Math.floor(Date.now())
const hasDmIdentity = (dm: api.DmDiscovery) =>
  typeof dm?.id === 'string' && typeof dm.peer?.id === 'string' && typeof dm.peer.active === 'boolean'
const hasDmBaseline = (dm: Partial<api.Dm>) =>
  [dm.as_of_seq, dm.read_seq, dm.unread_count, dm.main_unread_count, dm.mention_unread_count]
    .every(value => value !== undefined && Number.isSafeInteger(value) && value >= 0)
const validDmPage = (page: api.DmList | api.DmChanges, baselines: boolean) =>
  Array.isArray(page?.dms) &&
  (baselines
    ? page.next_cursor === null || typeof page.next_cursor === 'string'
    : typeof page.next_cursor === 'string' && 'caught_up' in page && typeof page.caught_up === 'boolean') &&
  page.dms.length <= 50 && page.dms.every(dm =>
    hasDmIdentity(dm) && ((!baselines && !('as_of_seq' in dm)) || hasDmBaseline(dm))) && completeCountFields(page)
export function dmError(r: Exclude<api.Result<unknown>, { ok: true }>): string {
  if (r.kind === 'http' && r.error === 'member_not_found') return 'このメンバーとのダイレクトメッセージは開けません。'
  if (r.kind === 'http' && r.status === 403) return 'ダイレクトメッセージを開く権限がありません。'
  return 'ダイレクトメッセージを確認できませんでした。通信状況を確認してください。'
}

/** Five lanes share the #307 target's deadline, cancellation, debounce and single-flight gate. */
export function createDms(options: {
  api: DmsApi; activity: Activity; watched(id: string): boolean
  baseline(dm: api.Dm, replace: boolean): void; drop(id: string): void
  select(id: string): void; processed?(identity: api.DmDiscovery): void
  waitForReady?: boolean
  random?: () => number; timeoutMs?: number
}) {
  const list = createDmList(options.waitForReady)
  let busy = false, error = '', mutation: api.OpenDmRequest | undefined
  let openTicket: number | undefined, active: DmRequest | undefined
  let openCanSelect: (() => boolean) | undefined
  // A confirmed open whose POST snapshot a boundary fenced; re-read once by id (B2.5, #956).
  let fenced: api.Dm | undefined, rereadTicket: number | undefined
  const random = options.random ?? Math.random
  const listeners = new Set<() => void>()
  const notify = () => listeners.forEach(listener => listener())
  function dispatch(input: DmInput, openError?: string) {
    const result = list.step(input)
    if (openError && (result.decision === Decision.Apply || result.decision === Decision.Close)) error = openError
    for (const effect of result.effects) {
      if (effect.type === 'baseline') options.baseline(effect.dm, effect.replace)
      else if (effect.type === 'drop') options.drop(effect.id)
      else if (effect.type === 'processed') options.processed?.(effect.identity)
      else if (effect.type === 'recovered') {
        error = ''
        const canSelect = openCanSelect
        openCanSelect = undefined
        if (!canSelect || canSelect()) options.select(effect.id)
      }
    }
    if (result.state.recoveryAbsent) openCanSelect = undefined
    const closing = result.effects.some(effect => effect.type === 'close')
    if (closing || (input.type !== 'open_failure' && (input.type !== 'opened' || result.decision === Decision.Apply))) notify()
    if (closing) {
      openCanSelect = undefined
      target.close(); mutationTarget.close(); rereadTarget.close(); listeners.clear()
    }
    return result
  }
  function acceptOpen(id: number, dm: api.Dm, renewed: boolean) {
    const { decision } = dispatch({ type: 'opened', id, dm, renewed })
    if (decision === Decision.Apply) {
      const canSelect = openCanSelect
      openCanSelect = undefined
      if (!canSelect || canSelect()) options.select(dm.id)
    }
    return decision
  }
  function plan(delay = 200) {
    const now = nowMs()
    const next = list.nextWake(now)
    if (next !== undefined) target.invalidate('notice', Math.max(delay, next - now))
  }
  const target = createActivityTarget<{ request: DmRequest; data: api.DmList | api.DmChanges } | null>({
    manualRetry: true, random, timeoutMs: options.timeoutMs,
    async load(signal) {
      const [effect] = dispatch({ type: 'wake', now: nowMs() }).effects
      active = effect?.type === 'request' ? effect.request : undefined
      if (!active) return { ok: true, data: null }
      const request = active
      const discovery = request.lane === 'delta' || request.lane === 'coverage'
      const result = discovery
        ? await options.api.changes({ lane: request.lane, ...(request.cursor === undefined ? {} : { cursor: request.cursor }) }, signal)
        : await options.api.list(request.lane === 'held' ? { channel_id: request.ids } : request.cursor === undefined ? {} : { cursor: request.cursor }, signal)
      if (result.ok && !validDmPage(result.data, !discovery)) return { ok: false, kind: 'network' }
      return result.ok ? { ok: true, data: { request, data: result.data } } : result
    },
    accept(value) { if (value) dispatch({ type: 'result', ...value }) },
    error(result) {
      if (!active) return
      const now = nowMs()
      // Round retry hints up to the bridge's millisecond unit, and bound the resulting deadline.
      const hint = Math.ceil(result.retryAfterMs ?? 0)
      const after = Math.min(Math.max(0, hint || 0), Number.MAX_SAFE_INTEGER - now)
      dispatch({ type: 'failure', request: active, now, after, draw: random(),
        terminal: !retryable(result), stop: terminal(result) })
    },
    settled() { active = undefined; plan() },
  })
  function invalidate(reason: Invalidation = 'notice', delay = 200, notice = false) {
    if (list.get().closed) return
    dispatch({ type: 'demand', boundary: reason !== 'notice', periodic: reason === 'periodic', notice,
      replace: reason === 'reconcile' || reason === 'periodic' ? list.get().rows.filter(r => !options.watched(r.identity.id)).map(r => r.identity.id) : [] })
    plan(delay)
  }
  const activityTarget: ActivityTarget = {
    // Server notices that may reveal an undiscovered DM spend the run's notice delta; ready, reset, O5 and own work never do.
    invalidate: (reason = 'notice', delay, discovery = false) => invalidate(reason, delay, discovery && (reason === 'notice' || reason === 'access')),
    disconnected() { if (!list.get().paused) { dispatch({ type: 'pause' }); target.suspend() } },
    close,
  }
  const release = options.activity.hold('dms', activityTarget)
  const mutationTarget = createActivityTarget<api.Dm>({
    manualRetry: true, timeoutMs: options.timeoutMs,
    load: async signal => {
      const result = await options.api.open(mutation!, signal)
      return result.ok && (!hasDmIdentity(result.data) || !hasDmBaseline(result.data) || !completeCountFields(result.data)) ? { ok: false, kind: 'network' } : result
    },
    accept(dm) {
      // A POST snapshot never restores list authority after a notice/access/socket boundary.
      if (openTicket === undefined) return
      const decision = acceptOpen(openTicket, dm, mutation?.renew === true)
      if (decision === Decision.Stale) fenced = dm
      if (decision === Decision.Apply || decision === Decision.Stale) invalidate('access')
    },
    error(result) {
      if (openTicket === undefined) return
      const { decision } = dispatch({ type: 'open_failure', id: openTicket, stop: terminal(result) }, dmError(result))
      if (decision !== Decision.Apply) return
      invalidate('access')
      if (retryable(result) && mutation) dispatch({ type: 'recover', peer: mutation.member_id })
    },
    settled() { if (!fenced) finish() },
  })
  const rereadTarget = createActivityTarget<api.DmList>({
    manualRetry: true, timeoutMs: options.timeoutMs,
    load: async signal => {
      const result = await options.api.list({ channel_id: [fenced!.id] }, signal)
      return result.ok && !validDmPage(result.data, true) ? { ok: false, kind: 'network' } : result
    },
    accept(list) {
      const confirmed = fenced!
      const dm = list.dms.find(d => d.id === confirmed.id && d.peer.id === confirmed.peer.id)
      fenced = undefined
      if (rereadTicket === undefined) return
      const decision = dm
        ? acceptOpen(rereadTicket, dm, mutation?.renew === true && dm.peer.active)
        : dispatch({ type: 'open_failure', id: rereadTicket, stop: false }).decision
      if (decision === Decision.Stale || (!dm && decision === Decision.Apply)) recover(confirmed)
    },
    error(result) {
      if (rereadTicket === undefined) return
      const { decision } = dispatch({ type: 'open_failure', id: rereadTicket, stop: terminal(result) })
      if (decision === Decision.Apply) recover(fenced!)
      fenced = undefined
    },
    settled() {
      if (fenced && rereadTicket !== undefined) {
        const { decision } = dispatch({ type: 'open_failure', id: rereadTicket, stop: false })
        if (decision === Decision.Apply) recover(fenced)
        fenced = undefined
      }
      finish()
    },
  })
  // The POST already committed, so recovery keeps a confirmed renewal's send-block clearing.
  function recover(dm: api.Dm) { dispatch({ type: 'recover', peer: dm.peer.id, renewed: mutation?.renew === true }) }
  function finish() {
    if (!list.get().recoveryPeer) openCanSelect = undefined
    busy = false; notify(); plan()
  }
  function close() { if (!list.get().closed) dispatch({ type: 'close' }) }
  if (!options.waitForReady) plan()
  return {
    get: () => ({ ...list.get(), busy, message: error || (list.get().error ? 'ダイレクトメッセージを確認できませんでした。通信状況を確認して、もう一度お試しください。' : '') }),
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    activityTarget,
    resetHistory() {
      if (list.get().closed) return
      target.suspend(); mutationTarget.suspend(); rereadTarget.suspend()
      active = undefined; mutation = undefined; openTicket = undefined; rereadTicket = undefined; openCanSelect = undefined; busy = false; error = ''; fenced = undefined
      dispatch({ type: 'history_reset' })
    },
    ready() { dispatch({ type: 'resume' }); plan() },
    trackSelection(id: string | null) { dispatch({ type: 'select', id }) },
    select(id: string) { dispatch({ type: 'select', id }); options.select(id) },
    browse() { dispatch({ type: 'browse' }); plan() },
    refresh() { invalidate() },
    access(id: string, revoked = false) { dispatch({ type: 'access', id, revoked }); plan() },
    peerRefusal(id: string, result: api.Result<unknown>) {
      if (!result.ok && result.kind === 'http' && (result.error === 'dm_peer_deactivated' || result.error === 'dm_peer_access_lapsed')) {
        dispatch({ type: 'peer_refusal', id, error: result.error }); invalidate('access')
      }
    },
    async open(memberId: string, renew = false, canSelect?: () => boolean) {
      if (list.get().closed || busy) return
      const body = { member_id: memberId, ...(renew ? { renew: true } : {}) }
      busy = true; error = ''; mutation = body; openCanSelect = canSelect
      invalidate('access')
      if (mutation !== body) return
      openTicket = list.startOpen()
      if (openTicket === undefined) { finish(); return }
      notify()
      await mutationTarget.refresh()
      // The open's own commit notice usually fences its snapshot. A read-only GET of that DM under current
      // authority lets it select without waiting for list recovery's next O5 slot. Repeating the POST would
      // not be read-only: with renew it can renew again or meet a deactivated peer. open() resolves only
      // after the re-read, because the caller navigates from the selection it leaves.
      if (list.get().closed || mutation !== body || !fenced) return
      if (list.get().paused) { recover(fenced); fenced = undefined; finish(); return }
      rereadTicket = list.startOpen()
      if (rereadTicket === undefined) { fenced = undefined; finish(); return }
      await rereadTarget.refresh()
    },
    close() { close(); release() },
  }
}
export type Dms = ReturnType<typeof createDms>
