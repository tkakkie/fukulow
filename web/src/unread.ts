import * as api from './api'
import { createChannelAccess, type ChannelAccess } from './channel-access'
import { markChannelsRead } from './channels'
import { createRequestDeadlines } from './request-deadlines'
import type { ChannelList, Dm, MarkReadRequest, Message, ReadPosition, Result, TopicSummaryResponse, UnreadChannel } from './api'
import type { createSync } from './sync'
import { observeGeneration } from './observe-generation'
import { observeReadAccess } from './projection-read-fences'
import { coversTopicCounts, ordinarySummaryFailure, stampTopicEvidence, topicBaselineStarts, type TopicCountRequirement } from './topic-summary-requests'
import type { Topics } from './topics'
import type { TopicBaseline } from './topic-selectors'
import { MAIN_MESSAGE_LIMIT, TOPIC_MESSAGE_LIMIT } from './protocol-types'
import { backoffCap } from './reconnect'
import { completeCountFields, chooseBaseline, chooseChannelBaseline, coveredThrough, inScope, mainBaseline, recordCoverage,
  needsUnreadRecord, scopeCount, sequenceToSubmit, topicBaseline, type AggregateBaseline, type Coverage, type ScopeBaseline, type UnreadScope, type UnreadRecord } from './unread-counts'
export type { UnreadScope } from './unread-counts'

type Sync = ReturnType<typeof createSync>
export type UnreadApi = {
  listChannels(signal?: AbortSignal, readId?: string): Promise<Result<ChannelList>>
  markRead(scope: UnreadScope, body: MarkReadRequest): Promise<Result<ReadPosition>>
  getTopicSummary(channel: string, topic: string): Promise<Result<TopicSummaryResponse>>
}
export const unreadApi = (org: string, generation: () => string | undefined = () => undefined): UnreadApi => ({
  listChannels: (signal, readId) => api.listChannels(org, undefined, signal, { history_generation: generation() }, readId),
  markRead: (s, body) => s.topicId === null ? api.markChannelRead(org, s.channel, body) : api.markTopicRead(org, s.channel, s.topicId, body),
  getTopicSummary: (c, t) => api.getTopicSummary(org, c, t, undefined, undefined, { history_generation: generation() }),
})
// At most the union of sync, main and the active Topic bodies, plus one visit marker.
export const UNREAD_RECORD_LIMIT = MAIN_MESSAGE_LIMIT * 2 + TOPIC_MESSAGE_LIMIT
type TopicRecovery = { invalidatedAt: number; after: number; stopped?: true }
type Scope = { baseline?: ScopeBaseline; position: number; requiredPosition: number; stopped: boolean; error: boolean;
  topicMissing?: true; recovery?: TopicRecovery;
  operation?: symbol; intent?: MarkReadRequest; queued?: MarkReadRequest; timer?: ReturnType<typeof setTimeout>; attempt: number }
const scopeState = (): Scope => ({ position: 0, requiredPosition: 0, stopped: false, error: false, attempt: 0 })
type MainReadAck = { readSeq: number; token: symbol; historyEpoch: number; session: number; connection: number }
const channelState = () => ({ token: Symbol(), main: scopeState(), topics: new Map<string, Scope>(),
  initialMainEntry: undefined as { readSeq: number; asOfSeq: number } | undefined,
  mainReadAck: undefined as MainReadAck | undefined,
  archived: undefined as boolean | undefined,
  records: new Map<number, UnreadRecord>(), lostThrough: 0, unwatchedThrough: 0, aggregate: undefined as AggregateBaseline | undefined, accepted: 0, requiredAfter: 0, requiredAggregateAfter: 0, requiredBase: 0,
  heldPositions: new Map<string, number>(), stopped: false, error: false,
  summaryReads: new Map<string, symbol>(), queuedSummaries: new Set<string>(), ignoredBaselines: new WeakSet<TopicBaseline>(), observedBaselines: new WeakSet<TopicBaseline>(),
  summaryTimers: new Map<string, ReturnType<typeof setTimeout>>(), summaryAttempts: new Map<string, number>() })
type Channel = ReturnType<typeof channelState>
type Visit = { id: symbol; scope: UnreadScope; boundary: number | null; unreadAtEntry: number | null; presented: Set<number>; covered: Coverage[]; needsPresentation: boolean; firstUnread?: UnreadRecord; initialThrough?: number }

/** Session/Organization-owned CRUD controller. The sync protocol supplies records and lifecycle only. */
export function createUnread(sync: Sync, options: { api: UnreadApi; topics?: Topics; readTopicSummary?: Topics['readTopicSummary']; requestTimeoutMs?: number; refreshList?: () => Promise<void>; ensureList?: () => Promise<void>; refreshArchived?(): void; refreshDms?(): void; isDm?(id: string): boolean; channelAccess?: ChannelAccess }) {
  const channelAccess = options.channelAccess ?? sync.channelAccess ?? createChannelAccess()
  const channels = new Map<string, Channel>()
  const listeners = new Set<() => void>()
  const channelListeners = new Map<string, Set<() => void>>()
  const snapshots = new Map<string, ReturnType<typeof snapshot>>()
  const deadlines = createRequestDeadlines()
  let previous = sync.get(), closed = false, session = 0, epoch = 0, issue = 0
  let list: symbol | undefined, queuedList = false, listTimer: ReturnType<typeof setTimeout> | undefined, listAttempt = 0
  let visit: Visit | undefined, visible = false
  const notify = (changed?: string | Iterable<string>) => {
    if (changed === undefined) {
      snapshots.clear()
      for (const ls of channelListeners.values()) ls.forEach(l => l())
      listeners.forEach(l => l())
      return
    }
    const ids = typeof changed === 'string' ? new Set([changed]) : new Set(changed)
    if (ids.size === 0) return
    for (const id of ids) snapshots.delete(id)
    for (const id of ids) channelListeners.get(id)?.forEach(l => l())
    listeners.forEach(l => l())
  }
  const getChannel = (id: string) => {
    let c = channels.get(id)
    if (!c) channels.set(id, c = channelState())
    return c
  }
  const getScope = (c: Channel, topic: string | null) => {
    if (topic === null) return c.main
    let s = c.topics.get(topic)
    if (!s) c.topics.set(topic, s = scopeState())
    return s
  }
  function needed(c: Channel, m: UnreadRecord) {
    const s = m.topic_id === null ? c.main : c.topics.get(m.topic_id)
    // requiredBase/requiredAfter fence baseline authority, not record coverage.
    const aggregateAfter = m.topic_id === null ? Infinity : Math.max(c.aggregate?.as_of_seq ?? 0,
      c.heldPositions.get(m.topic_id) ?? s?.position ?? 0)
    const visitAfter = visit && inScope(m, visit.scope) ? visit.boundary ?? 0 : Infinity
    // Aggregate W/positions never retreat; a visit pins its boundary until it ends.
    // Only a replacement scope baseline can need rows below a previous pruning window.
    return needsUnreadRecord(m.created_seq, s?.baseline, aggregateAfter, visitAfter)
  }
  // Stream events only filter their input; rescan retained rows at baseline refreshes/visit changes.
  function prune(c: Channel) {
    for (const [seq, m] of c.records) if (!needed(c, m)) c.records.delete(seq)
  }
  function rememberFirstUnread(id: string, c: Channel) {
    if (!visit || visit.scope.channel !== id || visit.boundary === null || visit.firstUnread) return
    const through = coveredThrough(visit.boundary, coverage(visit.scope))
    for (const m of c.records.values()) if (inScope(m, visit.scope) && m.created_seq > visit.boundary && m.created_seq <= through &&
      (visit.initialThrough === undefined || (!m.deleted && m.created_seq <= visit.initialThrough)) &&
      (!visit.firstUnread || m.created_seq < visit.firstUnread.created_seq)) visit.firstUnread = m
    if (!visit.firstUnread && visit.initialThrough !== undefined && through >= visit.initialThrough) visit.initialThrough = visit.boundary
  }
  function boundRecords(id: string, c: Channel) {
    rememberFirstUnread(id, c)
    if (c.records.size <= UNREAD_RECORD_LIMIT) return
    const p = options.topics?.get(id)
    const bodies = new Set((sync.get().channels[id]?.messages ?? []).map(m => m.created_seq))
    for (const line of p?.lines ?? []) if (line.kind === 'message') bodies.add(line.message.created_seq)
    for (const topic of c.topics.keys()) for (const m of p?.topic(topic).messages ?? []) bodies.add(m.created_seq)
    const target = Math.min(UNREAD_RECORD_LIMIT, Math.max(bodies.size, UNREAD_RECORD_LIMIT - MAIN_MESSAGE_LIMIT))
    // Keep current projection pages so a refetched older prefix can be presented safely.
    for (const [seq] of [...c.records].sort((a, b) => Number(bodies.has(a[0])) - Number(bodies.has(b[0])))) {
      if (c.records.size <= target) break
      c.records.delete(seq); c.lostThrough = Math.max(c.lostThrough, seq)
    }
    c.requiredBase = Math.max(c.requiredBase, c.lostThrough)
    if (visit?.scope.channel === id) for (const seq of visit.presented) if (!c.records.has(seq)) visit.presented.delete(seq)
    // A pending read (including its backoff) absorbs newer recovery requirements.
    // Its completion checks the latest requiredBase before scheduling another read.
    if (!list && listTimer === undefined && listNeedsRecovery(c)) void refresh()
    for (const [topic, s] of c.topics) if (needsRecovery(c, s) &&
      !c.summaryReads.has(topic) && !c.summaryTimers.has(topic)) void refreshTopic(id, topic)
  }
  function collectRecord(c: Channel, m: Message, mutationEvent = false): boolean {
    let invalidated = false
    if (m.deleted || m.version > m.created_seq) {
      const baselines = [c.main.baseline?.asOfSeq, c.aggregate?.as_of_seq, ...[...c.topics.values()].map(s => s.baseline?.asOfSeq)]
      if (m.version > c.requiredBase && (mutationEvent || baselines.some(w => w !== undefined && m.created_seq <= w && m.version > w))) {
        c.requiredBase = m.version
        invalidated = true
        if (!list && listTimer === undefined && (!c.main.baseline || !c.aggregate || listNeedsRecovery(c))) void refresh()
        for (const [topic, s] of c.topics) if (needsRecovery(c, s) &&
          !c.summaryReads.has(topic) && !c.summaryTimers.has(topic)) void refreshTopic(m.channel_id, topic)
      }
    }
    if (m.sender === sync.get().selfId) return invalidated
    const old = c.records.get(m.created_seq)
    if (!needed(c, m) || (old?.id === m.id && ((old.version ?? 0) >= m.version || (old.deleted && !m.deleted)))) return invalidated
    const { id, created_seq, channel_id, topic_id, sender, version, deleted } = m
    const mentions = (m.mentions ?? []).some(target => target.member_id === sync.get().selfId) ? [{ member_id: sync.get().selfId }] : []
    c.records.set(m.created_seq, { id, created_seq, channel_id, topic_id, sender, version, deleted, mentions })
    return true
  }
  const active = () => !closed && sync.get().running && sync.get().organization === 'available'
  const watched = (id: string) => active() && !channelAccess.isRevoked(id) && sync.get().channels[id]?.watched === true && sync.get().channels[id]?.state !== 'unavailable' && !channels.get(id)?.stopped
  const stopScope = (s: Scope) => {
    if (s.timer !== undefined) clearTimeout(s.timer)
    s.timer = undefined; s.operation = undefined; s.intent = undefined; s.queued = undefined
  }
  const fence = (id: string, c: Channel) => {
    c.initialMainEntry = undefined
    c.mainReadAck = undefined
    c.token = Symbol(); stopScope(c.main); c.topics.forEach(stopScope); c.summaryReads.clear(); c.queuedSummaries.clear(); deadlines.cancel(id)
    c.summaryTimers.forEach(clearTimeout); c.summaryTimers.clear()
    if (visit?.scope.channel === id) visit = undefined
  }
  const cancelList = () => {
    list = undefined; queuedList = false
    if (listTimer !== undefined) clearTimeout(listTimer)
    listTimer = undefined
  }
  function reset() {
    epoch++; cancelList(); channels.forEach((c, id) => fence(id, c)); channels.clear(); deadlines.cancel(); visit = undefined; notify()
  }
  async function request<T>(run: () => Promise<Result<T>>, channel?: string): Promise<Result<T>> {
    const account = session
    const fallback: Result<T> = { ok: false, kind: 'network' }
    const operation = channel !== undefined
      ? channelAccess.defer(channel, channelAccess.generation(channel), run, fallback)
      : Promise.resolve().then(run).catch(() => fallback)
    observeReadAccess(sync, operation, account, () => session)
    const historyEpoch = sync.get().historyEpoch
    const deadline = deadlines.start<Result<T>>({ ok: false, kind: 'network' }, { channel, timeoutMs: options.requestTimeoutMs ?? 30_000 })
    try {
      const result = await Promise.race([operation, deadline.until])
      if (historyEpoch !== sync.get().historyEpoch) return { ok: false, kind: 'network' }
      if (observeGeneration(sync, result) === 'stale') return { ok: false, kind: 'network' }
      return result.ok && !completeCountFields(result.data) ? { ok: false, kind: 'network' } : result
    } finally { deadline.clear() }
  }
  const retryDelay = (attempt: number, r: Result<unknown>) => Math.max(backoffCap(attempt), !r.ok ? r.retryAfterMs ?? 0 : 0)
  const retryable = (r: Result<unknown>) => !r.ok && (r.kind === 'network' || r.status === 429 || r.status >= 500)
  function acceptScope(s: Scope, b: ScopeBaseline) {
    s.baseline = chooseBaseline(s.baseline, b)
    // Accepted baselines and successful mark-read responses supply persisted positions.
    s.position = Math.max(s.position, s.baseline.readSeq)
    // A newer W can carry an older readSeq, even when no Messages were observed.
    // Refetch through the persisted position rather than subtract a possibly missing prefix.
    if (s.position > s.baseline.readSeq) {
      s.requiredPosition = Math.max(s.requiredPosition, s.position)
    }
    s.error = s.baseline.readSeq < s.requiredPosition
  }
  async function ensure() {
    if (!active()) return
    options.refreshArchived?.()
    options.refreshDms?.()
    if (options.ensureList) return options.ensureList()
    return refresh()
  }
  async function refresh(retryTokens?: Map<string, symbol>) {
    if (!active()) return
    options.refreshArchived?.()
    options.refreshDms?.()
    if (options.refreshList) return options.refreshList()
    // Before discovery there are no Channel generations to scope a list retry to.
    const discovering = channels.size === 0
    const eligible = (id: string, c: Channel) => !c.stopped && (!retryTokens || retryTokens.get(id) === c.token)
    if (retryTokens && !discovering && ![...channels].some(([id, c]) => eligible(id, c))) return
    if (list) { queuedList = true; return }
    if (listTimer !== undefined) { clearTimeout(listTimer); listTimer = undefined }
    const token = Symbol(), generation = epoch, number = ++issue
    const accessSnapshot = channelAccess.capture()
    list = token
    const tokens = new Map([...channels].filter(([id, c]) => eligible(id, c)).map(([id, c]) => [id, c.token]))
    const r = await request(() => options.api.listChannels(undefined, markChannelsRead([discovering ? 'initial' : 'reconcile'])))
    if (!active() || generation !== epoch || list !== token) return
    if (r.ok) {
      list = undefined
      const blocked = visitBlocked()
      const changed = new Set<string>()
      for (const row of r.data.channels) {
        if (!accessSnapshot.isCurrent(row.id)) continue
        if (retryTokens && !discovering && !tokens.has(row.id)) continue
        const existing = channels.get(row.id)
        if (existing && tokens.get(row.id) !== existing.token) continue
        const c = getChannel(row.id)
        if (c.stopped || sync.get().channels[row.id]?.state === 'unavailable') continue
        const prevError = c.error
        const prevMainBase = c.main.baseline, prevMainPos = c.main.position, prevMainErr = c.main.error
        const prevAgg = c.aggregate, prevHeld = c.heldPositions.size
        c.error = false
        acceptScope(c.main, mainBaseline(row))
        if (number > c.accepted && number >= c.requiredAfter && (!c.aggregate || row.as_of_seq >= c.aggregate.as_of_seq)) {
          c.aggregate = chooseChannelBaseline(c.aggregate, row); c.accepted = number
          c.requiredAfter = 0; c.heldPositions.clear()
        }
        prune(c)
        const aggChanged = prevAgg?.as_of_seq !== c.aggregate?.as_of_seq ||
          prevAgg?.read_seq !== c.aggregate?.read_seq ||
          prevAgg?.unread_count !== c.aggregate?.unread_count ||
          prevAgg?.main_unread_count !== c.aggregate?.main_unread_count ||
          prevAgg?.mention_unread_count !== c.aggregate?.mention_unread_count ||
          prevAgg?.main_mention_unread_count !== c.aggregate?.main_mention_unread_count
        if (
          !existing ||
          prevError !== c.error ||
          prevMainBase !== c.main.baseline ||
          prevMainPos !== c.main.position ||
          prevMainErr !== c.main.error ||
          aggChanged ||
          prevHeld !== c.heldPositions.size
        ) {
          changed.add(row.id)
        }
      }
      const unresolved = new Map([...channels].filter(([id, c]) => tokens.get(id) === c.token && !c.stopped &&
        listNeedsRecovery(c)))
      if (unresolved.size > 0) {
        const affected = new Map([...unresolved].map(([id, c]) => [id, c.token]))
        listTimer = setTimeout(() => { listTimer = undefined; void refresh(affected) }, retryDelay(listAttempt++, r))
      } else listAttempt = 0
      if (resolveBoundary() && visit) changed.add(visit.scope.channel)
      else if (blocked && visit) enqueue(visit)
      notify(changed)
    } else if (!api.isOrganizationUnavailable(r)) {
      const affected = new Map([...tokens].filter(([id, token]) => {
        const c = channels.get(id)
        return c && !c.stopped && c.token === token
      }))
      const retry = retryable(r) && (discovering || affected.size > 0 || queuedList)
      // The queued retry also owns baselines first requested during the failed read.
      if (retry && queuedList) {
        for (const [id, c] of channels) {
          if (!c.stopped && !c.main.baseline && accessSnapshot.isCurrent(id)) affected.set(id, c.token)
        }
      }
      affected.forEach((_, id) => { getChannel(id).error = true })
      if (retry) {
        let retryScope = queuedList ? undefined : affected
        queuedList = false
        listTimer = setTimeout(() => { listTimer = undefined; void refresh(retryScope) }, retryDelay(listAttempt++, r))
        // Keep the request current during notification so listener refreshes join the retry.
        notify(affected.keys())
        if (list === token) {
          if (queuedList) retryScope = undefined
          queuedList = false
          list = undefined
        }
        return
      }
      list = undefined
      notify(affected.keys())
    } else list = undefined
    if (queuedList) { queuedList = false; void refresh() }
  }
  const needsRecovery = (c: Channel, s: Scope) => s.error || s.recovery !== undefined || (s.baseline !== undefined &&
    (s.baseline.asOfSeq < c.requiredBase || s.baseline.readSeq < s.requiredPosition))
  const listNeedsRecovery = (c: Channel) => needsRecovery(c, c.main) || (c.aggregate !== undefined && c.aggregate.as_of_seq < c.requiredBase)
  function count(id: string, c: Channel, topic: string | null, records: Iterable<UnreadRecord> = c.records.values(), mention = false): number | null {
    const s = getScope(c, topic)
    if (!s.baseline || (s.position > s.baseline.readSeq && s.baseline.readSeq < c.lostThrough) || needsRecovery(c, s) || s.stopped || c.stopped || c.error) return null
    return scopeCount(s.baseline, s.position, records, { channel: id, topicId: topic }, sync.get().selfId, mention)
  }
  function aggregateCount(id: string, c: Channel, mention = false): number | null {
    const b = c.aggregate, main = count(id, c, null, c.records.values(), mention)
    if (!b || c.accepted < c.requiredAggregateAfter || b.as_of_seq < c.requiredBase || main === null) return null
    let topicPart = mention ? b.mention_unread_count - b.main_mention_unread_count : b.unread_count - b.main_unread_count
    for (const m of c.records.values()) if (!m.deleted && m.topic_id !== null && m.sender !== sync.get().selfId && m.created_seq > b.as_of_seq &&
      m.created_seq > (c.heldPositions.get(m.topic_id) ?? c.topics.get(m.topic_id)?.position ?? 0) &&
      (!mention || (m.mentions ?? []).some(target => target.member_id === sync.get().selfId))) topicPart++
    return main + topicPart
  }
  function coverage(scope: UnreadScope): Coverage[] {
    const state = sync.get().channels[scope.channel]
    const ranges = recordCoverage(state?.messages ?? [])
    if (state?.streamBase !== undefined && state.cursor !== null) ranges.push({ after: Math.max(state.streamBase, channels.get(scope.channel)?.lostThrough ?? 0), through: state.cursor })
    const p = options.topics?.get(scope.channel)
    if (!p || p.unavailable) return ranges
    if (scope.topicId === null && p.main.asOfSeq !== undefined) ranges.push({
      after: p.main.hasMore ? (p.main.before ?? Infinity) - 1 : 0, through: p.main.through ?? p.main.asOfSeq })
    if (scope.topicId !== null) {
      const t = p.topic(scope.topicId)
      if (t.initialized) ranges.push({ after: t.hasMore ? (t.before ?? Infinity) - 1 : 0, through: t.through ?? 0 })
    }
    return ranges
  }
  function confirmInitialEntryRead(v: Visit, baseline?: ScopeBaseline): boolean {
    // Zero Unread from the same position covers T when the list watermark reaches T's.
    if (v.firstUnread || v.boundary === null || v.initialThrough === undefined || v.initialThrough <= v.boundary) return false
    const coversInitial = baseline?.readSeq === v.boundary && baseline.count === 0 && baseline.asOfSeq >= v.initialThrough
    if (!coversInitial) return false
    v.initialThrough = v.boundary
    return true
  }
  function resolveBoundary(): boolean {
    if (!visit) return false
    // A retained list baseline cannot account for history omitted by a pending bootstrap.
    if (sync.get().channels[visit.scope.channel]?.cursor == null) return false
    const c = getChannel(visit.scope.channel)
    if (visit.boundary !== null) {
      if (!confirmInitialEntryRead(visit, c.main.baseline)) return false
      enqueue(visit)
      return true
    }
    const initial = visit.scope.topicId === null ? c.initialMainEntry : undefined
    if (initial) {
      // T proves the entry position and the snapshot limit. Counts still come from the list.
      c.initialMainEntry = undefined
      visit.boundary = initial.readSeq; visit.initialThrough = initial.asOfSeq
    } else {
      const unread = count(visit.scope.channel, c, visit.scope.topicId)
      if (unread === null) return false
      visit.boundary = getScope(c, visit.scope.topicId).position; visit.unreadAtEntry = unread
    }
    rememberFirstUnread(visit.scope.channel, c)
    confirmInitialEntryRead(visit, c.main.baseline)
    prune(c)
    enqueue(visit)
    return true
  }
  const isVisit = (v: Visit) => visit === v && visible && watched(v.scope.channel)
  const visitBlocked = () => visit !== undefined && visit.scope.topicId === null && visit.boundary !== null &&
    count(visit.scope.channel, getChannel(visit.scope.channel), null) === null
  function recordVisitCoverage(v: Visit) {
    if (v.scope.topicId !== null) return
    const lost = channels.get(v.scope.channel)?.lostThrough ?? 0
    const merged: Coverage[] = []
    for (const range of [...v.covered, ...coverage(v.scope)].sort((a, b) => a.after - b.after)) {
      const after = Math.max(range.after, lost)
      if (after >= range.through) continue
      const last = merged.at(-1)
      if (last && after <= last.through) last.through = Math.max(last.through, range.through)
      else merged.push({ after, through: range.through })
    }
    if (merged.length > MAIN_MESSAGE_LIMIT) merged.splice(0, merged.length - MAIN_MESSAGE_LIMIT)
    v.covered = merged
  }
  function visitCoverage(v: Visit): Coverage[] {
    const ranges = coverage(v.scope)
    if (v.scope.topicId !== null) return ranges
    const lost = channels.get(v.scope.channel)?.lostThrough ?? 0
    for (const range of v.covered) {
      const after = Math.max(range.after, lost)
      if (after < range.through) ranges.push({ after, through: range.through })
    }
    return ranges
  }
  function enqueue(v: Visit) {
    if (!isVisit(v) || v.needsPresentation) return
    const c = getChannel(v.scope.channel), s = getScope(c, v.scope.topicId)
    if (count(v.scope.channel, c, v.scope.topicId) === null) return
    const seq = sequenceToSubmit(s.position, c.records.values(), visitCoverage(v), v.presented, v.scope, sync.get().selfId)
    if (seq <= s.position || seq <= (s.intent?.read_seq ?? 0) || seq <= (s.queued?.read_seq ?? 0)) return
    s.queued = { history_generation: sync.get().historyGeneration, read_seq: seq }
    if (!s.intent) void submit(v, c, s)
  }
  async function submit(v: Visit, c: Channel, s: Scope) {
    if (!isVisit(v) || s.stopped) return
    if (v.scope.topicId !== null && count(v.scope.channel, c, v.scope.topicId) === null) {
      stopScope(s)
      return
    }
    if (!s.intent) { s.intent = s.queued; s.queued = undefined }
    const intent = s.intent
    if (!intent) return
    const token = Symbol(), generation = c.token
    const accessGen = channelAccess.generation(v.scope.channel)
    const { historyEpoch, connection } = sync.get(), account = session
    s.operation = token
    const r = await request(() => options.api.markRead(v.scope, intent), v.scope.channel)
    if (!isVisit(v) || !channelAccess.isCurrent(v.scope.channel, accessGen) || c.token !== generation || s.operation !== token) return
    s.operation = undefined
    if (r.ok) {
      if (v.scope.topicId !== null) {
        if (!c.heldPositions.has(v.scope.topicId)) c.heldPositions.set(v.scope.topicId, s.position)
        c.requiredAfter = issue + 1
      }
      s.position = Math.max(s.position, r.data.read_seq); s.error = false; s.intent = undefined; s.attempt = 0
      if (r.data.read_seq > intent.read_seq) {
        s.requiredPosition = Math.max(s.requiredPosition, r.data.read_seq)
        s.error = true
        if (v.scope.topicId === null) void refresh()
        else void refreshTopic(v.scope.channel, v.scope.topicId)
      }
      if (s.queued && s.queued.read_seq <= s.position) s.queued = undefined
      for (const seq of v.presented) if (seq <= s.position) v.presented.delete(seq)
      if (s.baseline && s.position > s.baseline.readSeq && s.baseline.readSeq < c.lostThrough) {
        s.requiredPosition = Math.max(s.requiredPosition, s.position); s.error = true
        if (v.scope.topicId === null) void refresh()
        else void refreshTopic(v.scope.channel, v.scope.topicId)
      }
      const current = sync.get()
      if (v.scope.topicId === null && !listNeedsRecovery(c) && connection !== null && current.connected &&
        connection === current.connection && historyEpoch === current.historyEpoch && account === session) {
        c.mainReadAck = { readSeq: r.data.read_seq, token: generation, historyEpoch, session: account, connection }
      }
      if (s.queued && count(v.scope.channel, c, v.scope.topicId) === null) s.queued = undefined
      if (v.scope.topicId !== null) void refresh()
      notify(v.scope.channel)
      if (s.queued) void submit(v, c, s)
    } else if (retryable(r)) {
      s.timer = setTimeout(() => { s.timer = undefined; void submit(v, c, s) }, retryDelay(s.attempt++, r))
    } else {
      stopScope(s); s.error = true; s.stopped = true
      if (!api.isOrganizationUnavailable(r) && api.isChannelDenial(r, { statuses: [404], localNotFound: 'topic_not_found' })) {
        fence(v.scope.channel, c); c.stopped = true
      }
      notify(v.scope.channel)
    }
  }
  function clearSummaryWork(c: Channel, topic: string) {
    clearTimeout(c.summaryTimers.get(topic))
    c.summaryTimers.delete(topic); c.summaryAttempts.delete(topic)
    c.summaryReads.delete(topic); c.queuedSummaries.delete(topic)
  }
  function topicRequirement(c: Channel, s: Scope): TopicCountRequirement {
    return { asOfSeq: c.requiredBase, readSeq: Math.max(s.position, s.requiredPosition), after: s.recovery?.after ?? -1 }
  }
  function acceptTopic(c: Channel, s: Scope, baseline: ScopeBaseline, startedAt: number): boolean {
    const previous = s.baseline, prevPos = s.position, prevErr = s.error, prevStop = s.stopped, recovery = s.recovery
    acceptScope(s, baseline)
    if (!s.error && coversTopicCounts(topicRequirement(c, s), baseline.asOfSeq, baseline.readSeq, startedAt)) {
      s.recovery = undefined
      if (s.topicMissing) { s.topicMissing = undefined; s.stopped = false }
    }
    return s.baseline !== previous || s.position !== prevPos || s.error !== prevErr || s.stopped !== prevStop || s.recovery !== recovery
  }
  async function refreshTopic(id: string, topic: string) {
    const c = getChannel(id), s = getScope(c, topic), token = c.token
    if (!watched(id) || s.stopped || s.recovery?.stopped) return
    if (c.summaryReads.has(topic)) { c.queuedSummaries.add(topic); return }
    if (c.summaryTimers.has(topic)) return
    const operation = Symbol()
    const accessGen = channelAccess.generation(id)
    c.summaryReads.set(topic, operation)
    let startedAt = 0
    const r = await request(async () => {
      if (!options.readTopicSummary) {
        startedAt = stampTopicEvidence()
        return options.api.getTopicSummary(id, topic)
      }
      const allowCached = !s.baseline && !s.recovery && !s.error
      const read = await options.readTopicSummary(id, topic, topicRequirement(c, s), allowCached)
      if (!read) return { ok: false, kind: 'network' }
      startedAt = read.startedAt
      return read.result
    }, id)
    if (!watched(id) || !channelAccess.isCurrent(id, accessGen) || c.token !== token || c.summaryReads.get(topic) !== operation) return
    c.summaryReads.delete(topic)
    const queued = c.queuedSummaries.delete(topic)
    const superseded = ordinarySummaryFailure(r) && startedAt < (s.recovery?.invalidatedAt ?? 0)
    if (r.ok && r.data.topic.id === topic) {
      acceptTopic(c, s, topicBaseline(r.data.as_of_seq, r.data.topic), startedAt)
      if (s.baseline && s.baseline.asOfSeq < c.requiredBase) s.error = true
    } else if (!superseded) {
      const failedAt = stampTopicEvidence()
      const recovery = s.recovery ??= { invalidatedAt: failedAt, after: failedAt }
      if (ordinarySummaryFailure(r)) recovery.stopped = true
      else if (!retryable(r)) {
        s.stopped = true
        if (!r.ok && r.kind === 'http' && r.status === 404 && r.error === 'topic_not_found') s.topicMissing = true
        if (!r.ok && !api.isOrganizationUnavailable(r) && api.isChannelDenial(r, { statuses: [404], localNotFound: 'topic_not_found' })) {
          fence(id, c); c.stopped = true
        }
      }
    }
    const unresolved = !s.baseline || needsRecovery(c, s)
    if (!unresolved) clearSummaryWork(c, topic)
    else if (!s.stopped && !s.recovery?.stopped) {
      if (superseded || (queued && r.ok)) void refreshTopic(id, topic)
      else {
        const attempt = c.summaryAttempts.get(topic) ?? 0
        c.summaryAttempts.set(topic, attempt + 1)
        c.summaryTimers.set(topic, setTimeout(() => { c.summaryTimers.delete(topic); void refreshTopic(id, topic) }, retryDelay(attempt, r)))
      }
    }
    const changed = new Set([id])
    if (resolveBoundary() && visit) changed.add(visit.scope.channel)
    prune(c); notify(changed)
  }
  function reconcileTopicSummary(id: string, c: Channel, topic: string, s: Scope, queueIfPending = false) {
    if (!needsRecovery(c, s) && !s.stopped && s.baseline) clearSummaryWork(c, topic)
    else if (queueIfPending || !c.summaryReads.has(topic)) void refreshTopic(id, topic)
  }
  function collect(id: string, c: Channel): boolean {
    if (!watched(id)) return false
    const p = options.topics?.get(id)
    let baselineChanged = false
    let recordAdded = false
    const observed: string[] = []
    // Merge first: filtering against the previous readSeq could discard rows the winner needs.
    for (const line of p && !p.unavailable ? p.topics : []) {
      if (line.baseline && !c.ignoredBaselines.has(line.baseline) && !c.observedBaselines.has(line.baseline)) {
        c.observedBaselines.add(line.baseline)
        const hadTopic = c.topics.has(line.topicId)
        const s = getScope(c, line.topicId)
        const first = s.baseline === undefined
        const accepted = acceptTopic(c, s, topicBaseline(line.baseline.asOfSeq, line.baseline.summary), topicBaselineStarts.get(line.baseline) ?? 0)
        if (first && needsRecovery(c, s) && c.summaryReads.has(line.topicId)) c.queuedSummaries.add(line.topicId)
        baselineChanged ||= !hadTopic || accepted
        observed.push(line.topicId)
      }
    }
    for (const m of sync.get().channels[id]?.messages ?? []) if (collectRecord(c, m)) recordAdded = true
    if (p && !p.unavailable) {
      for (const line of p.lines) if (line.kind === 'message' && collectRecord(c, line.message)) recordAdded = true
      for (const topic of c.topics.keys()) for (const m of p.topic(topic).messages) if (collectRecord(c, m)) recordAdded = true
    }
    for (const topic of observed) reconcileTopicSummary(id, c, topic, getScope(c, topic))
    if (baselineChanged) prune(c)
    boundRecords(id, c)
    if (c.topics.size > MAIN_MESSAGE_LIMIT) {
      const retained = new Set(p?.topics.map(t => t.topicId) ?? [])
      for (const [topic, scope] of [...c.topics].sort((a, b) => Number(retained.has(a[0])) - Number(retained.has(b[0])))) {
        if (c.topics.size <= MAIN_MESSAGE_LIMIT) break
        if (visit?.scope.channel === id && visit.scope.topicId === topic) continue
        stopScope(scope); c.topics.delete(topic); c.heldPositions.delete(topic)
        c.summaryReads.delete(topic); c.queuedSummaries.delete(topic)
        const timer = c.summaryTimers.get(topic)
        if (timer !== undefined) clearTimeout(timer)
        c.summaryTimers.delete(topic); c.summaryAttempts.delete(topic)
      }
      c.error = true; c.requiredAfter = issue + 1; c.requiredAggregateAfter = c.requiredAfter; void refresh()
    }
    return baselineChanged || recordAdded
  }
  function reconcile(syncChanged?: ReadonlySet<string>, records?: ReadonlyMap<string, Message[]>, mutations?: ReadonlySet<string>) {
    if (closed) return
    const next = sync.get(), before = previous
    previous = next
    if (!next.running || next.organization !== 'available') { if (before.running) reset(); return }
    if (before.historyEpoch !== next.historyEpoch) reset()
    // Watched Channels can keep their lifetime across reconnect, but their ACKs cannot.
    if (before.connection !== next.connection) for (const c of channels.values()) c.mainReadAck = undefined
    let rebootstrap = false, needBaseline = false, topicRebootstrap = false, moveRefresh = false
    const changed = new Set<string>()
    const selfChanged = before.selfId !== next.selfId
    if (selfChanged) {
      for (const id of [...channels.keys(), ...snapshots.keys(), ...channelListeners.keys()]) changed.add(id)
    }
    const candidates = !selfChanged && before.running === next.running && syncChanged
      ? syncChanged
      : new Set([...channels.keys(), ...Object.keys(next.channels)])
    for (const id of candidates) {
      if (channelAccess.isRevoked(id)) {
        const existing = channels.get(id)
        if (existing) { fence(id, existing); channels.delete(id); changed.add(id) }
        continue
      }
      const existed = channels.has(id)
      const old = before.channels[id], now = next.channels[id]
      if (!selfChanged && old === now && existed) continue
      let c = getChannel(id)
      let channelChanged = !existed
      if (now?.state === 'unavailable') {
        if (!c.stopped) {
          fence(id, c); c.stopped = true; c.records.clear(); c.aggregate = undefined; c.main = scopeState(); c.topics.clear()
          channelChanged = true
        }
        if (channelChanged) changed.add(id)
        continue
      }
      if (old?.watched && !now?.watched) {
        // Replay can resume at the cached cursor after the inactive window drops records.
        c.unwatchedThrough = Math.max(c.unwatchedThrough, old.cursor ?? 0)
        for (const m of c.records.values()) c.unwatchedThrough = Math.max(c.unwatchedThrough, m.version ?? m.created_seq)
        fence(id, c); c.records.clear(); c.heldPositions.clear()
        channelChanged = true
      }
      const resetHistory = (old?.cursor != null && now?.cursor === null) || before.historyEpoch !== next.historyEpoch
      const selected = now?.watched && (!old?.watched || old.state === 'unavailable')
      if (resetHistory || selected) {
        const oldBaselines = options.topics?.get(id).topics.flatMap(t => t.baseline ? [t.baseline] : []) ?? []
        const oldVisit = resetHistory && visit?.scope.channel === id ? visit : undefined
        const archived = c.archived
        const sameHistory = !resetHistory && old?.state !== 'unavailable' && !c.stopped
        const prevRequiredBase = sameHistory ? c.requiredBase : 0
        const lostThrough = sameHistory ? Math.max(c.lostThrough, c.unwatchedThrough, now?.cursor ?? 0) : 0
        const requiredBase = sameHistory ? Math.max(c.requiredBase, lostThrough) : 0
        const keepBaseline = sameHistory && options.refreshList !== undefined && !c.error &&
          c.main.baseline !== undefined && c.main.baseline.readSeq >= c.main.position && c.aggregate !== undefined &&
          c.main.baseline.asOfSeq >= requiredBase && c.aggregate.as_of_seq >= requiredBase && !listNeedsRecovery(c)
        const main = keepBaseline ? c.main : scopeState()
        if (sameHistory && !keepBaseline) {
          main.position = c.main.position
          main.requiredPosition = Math.max(c.main.requiredPosition, c.main.position)
        }
        const aggregate = keepBaseline ? c.aggregate : undefined
        const prevTopics = sameHistory ? c.topics : undefined
        fence(id, c)
        channels.set(id, c = { ...channelState(), archived, main, aggregate, requiredBase, lostThrough })
        if (resetHistory || old?.state === 'unavailable' || !options.ensureList) rebootstrap = true
        else if (!keepBaseline) needBaseline = true
        let anyStaleTopic = false
        for (const b of oldBaselines) {
          const topicId = b.summary.id
          const prevScope = prevTopics?.get(topicId)
          const keepTopic = sameHistory &&
            b.asOfSeq >= prevRequiredBase &&
            !prevScope?.error && !prevScope?.stopped && !prevScope?.topicMissing &&
            !prevScope?.recovery &&
            b.summary.read_seq >= Math.max(prevScope?.position ?? 0, prevScope?.requiredPosition ?? 0) &&
            !options.topics?.isSummaryStale?.(id, topicId)
          if (keepTopic) {
            const scope = getScope(c, topicId)
            scope.baseline = topicBaseline(Math.max(b.asOfSeq, requiredBase), b.summary)
            scope.position = Math.max(prevScope?.position ?? 0, b.summary.read_seq)
            scope.requiredPosition = Math.max(prevScope?.requiredPosition ?? 0, scope.position)
            c.observedBaselines.add(b)
          } else {
            anyStaleTopic = true
            c.ignoredBaselines.add(b)
            const scope = getScope(c, topicId)
            if (sameHistory && prevScope) {
              scope.position = prevScope.position
              scope.requiredPosition = Math.max(prevScope.requiredPosition, prevScope.position)
              if (prevScope.recovery) scope.recovery = { ...prevScope.recovery }
            }
          }
        }
        if (sameHistory && prevTopics) {
          for (const [topicId, prevScope] of prevTopics) {
            if (c.topics.has(topicId)) continue
            if (prevScope.position > 0 || prevScope.requiredPosition > 0 || prevScope.recovery) {
              const scope = getScope(c, topicId)
              scope.position = prevScope.position
              scope.requiredPosition = Math.max(prevScope.requiredPosition, prevScope.position)
              if (prevScope.recovery) scope.recovery = { ...prevScope.recovery }
            }
          }
        }
        if (!sameHistory || anyStaleTopic) topicRebootstrap = true
        if (oldVisit) visit = { id: Symbol(), scope: oldVisit.scope, boundary: null, unreadAtEntry: null, presented: new Set(), covered: [], needsPresentation: false }
        channelChanged = true
      }
      // Bootstrap omits history <= B from replay. A REST snapshot older than B cannot cover that prefix.
      if (now?.watched && old?.cursor == null && now.cursor !== null) {
        c.requiredBase = Math.max(c.requiredBase, now.streamBase ?? now.cursor)
        if (!c.main.baseline || !c.aggregate || listNeedsRecovery(c)) {
          if (options.ensureList) needBaseline = true
          else rebootstrap = true
        }
        topicRebootstrap = true
        channelChanged = true
      }
      // Out-of-order lower Moves leave moveSeq unchanged; moveEpoch still re-prunes records
      // that remained in sync after an earlier Move for another chain and restarts visit/refresh.
      if (now?.moveSeq !== undefined && old?.moveEpoch !== now.moveEpoch) {
        c.initialMainEntry = undefined
        const position = now.moveSeq
        c.requiredBase = Math.max(c.requiredBase, position)
        for (const [seq, message] of c.records)
          if ((message.version ?? seq) < position) c.records.delete(seq)
        if (visit?.scope.channel === id) {
          visit.boundary = null; visit.unreadAtEntry = null; visit.firstUnread = undefined; visit.initialThrough = undefined
          visit.presented.clear(); visit.covered = []; visit.needsPresentation = false
          const topic = visit.scope.topicId
          if (topic !== null) {
            // Absence is specific to the old projection. A Move can revive the same Topic identity.
            const scope = getScope(c, topic)
            if (scope.topicMissing) scope.stopped = false
            if (scope.recovery?.stopped) scope.recovery.stopped = undefined
            c.summaryReads.delete(topic); c.queuedSummaries.delete(topic)
            void refreshTopic(id, topic)
          }
        }
        moveRefresh = channelChanged = true
      }
      for (const m of records?.get(id) ?? []) if (collectRecord(c, m, mutations?.has(m.id))) channelChanged = true
      if (collect(id, c)) channelChanged = true
      if (now?.subscription?.confirmed && !old?.subscription?.confirmed) {
        for (const [topic, scope] of c.topics) if (scope.recovery && !c.summaryReads.has(topic)) void refreshTopic(id, topic)
      }
      if (visit?.scope.channel === id && old?.messages !== now?.messages) channelChanged = true
      if (channelChanged) changed.add(id)
    }
    if (resolveBoundary() && visit) changed.add(visit.scope.channel)
    notify(changed)
    if (channels.size > 0 && [...channels.values()].every(c => c.stopped)) { cancelList(); deadlines.cancel() }
    if (moveRefresh && !rebootstrap) void refresh()
    const started = !before.running && next.running
    const connected = !before.connected && next.connected
    if (started || connected || rebootstrap) {
      if (channels.size === 0 || [...channels.keys()].some(watched)) {
        if (connected || rebootstrap || !options.ensureList) void refresh()
        else void ensure()
      }
    } else if (needBaseline) {
      if (channels.size === 0 || [...channels.keys()].some(watched)) void ensure()
    }
    if (started || connected || rebootstrap || topicRebootstrap) {
      for (const [id, c] of channels) if (watched(id)) for (const [topic, scope] of c.topics) {
        if (!options.readTopicSummary || !scope.baseline || needsRecovery(c, scope)) void refreshTopic(id, topic)
      }
    }
  }
  const stopAccess = channelAccess.subscribe(change => {
    if (change.kind === 'revoke') {
      const c = channels.get(change.channelId)
      if (c) fence(change.channelId, c)
      channels.delete(change.channelId)
      notify(change.channelId)
    } else if (change.kind === 'grant' && change.wasRevoked) {
      const c = channels.get(change.channelId)
      if (c) fence(change.channelId, c)
      channels.set(change.channelId, channelState())
      notify(change.channelId)
    }
  })
  const unsubscribe = sync.subscribe((changed, records, _moves, _reactions, mutations) => reconcile(changed, records, mutations))
  const unsubscribeTopics = options.topics?.subscribe(topicChannels => {
    if (!active()) return
    const changed = new Set<string>()
    const targets = topicChannels && topicChannels.size > 0 ? topicChannels : channels.keys()
    for (const id of targets) {
      if (channelAccess.isRevoked(id)) continue
      const c = channels.get(id)
      if (!c) continue
      if (collect(id, c) || visit?.scope.channel === id) changed.add(id)
    }
    if (resolveBoundary() && visit) changed.add(visit.scope.channel)
    notify(changed)
  })
  const unsubscribeSummaries = options.topics?.subscribeSummary?.((id, response, startedAt) => {
    if (!active() || !watched(id)) return
    const c = channels.get(id), s = c?.topics.get(response.topic.id)
    if (!c || !s || !completeCountFields(response.topic)) return
    const changed = response.topic.read_seq >= s.position &&
      acceptTopic(c, s, topicBaseline(response.as_of_seq, response.topic), startedAt)
    reconcileTopicSummary(id, c, response.topic.id, s)
    if (changed) {
      prune(c)
      const ids = new Set([id])
      if (resolveBoundary() && visit) ids.add(visit.scope.channel)
      notify(ids)
    }
  })
  function snapshot(id: string) {
    if (channelAccess.isRevoked(id)) {
      return { generation: null, asOfSeq: null, unreadCount: null, mentionUnreadCount: null,
        main: { position: null, unreadCount: null, mentionUnreadCount: null, stopped: true, error: false },
        topics: {}, entry: null, stopped: true, error: false }
    }
    const c = channels.get(id)
    const topicRecords = new Map<string, UnreadRecord[]>()
    for (const m of c?.records.values() ?? []) if (m.topic_id !== null && c?.topics.has(m.topic_id)) {
      let records = topicRecords.get(m.topic_id)
      if (!records) topicRecords.set(m.topic_id, records = [])
      records.push(m)
    }
    const v = visit?.scope.channel === id ? visit : undefined
    let entry = null
    if (v) {
      const boundary = v.boundary
      const rows = [...(c?.records.values() ?? [])].filter(m => inScope(m, v.scope) && m.sender !== sync.get().selfId && boundary !== null && m.created_seq > boundary).sort((a, b) => a.created_seq - b.created_seq)
      const through = boundary === null ? 0 : coveredThrough(boundary, coverage(v.scope))
      const firstUnread = v.firstUnread ?? rows.find(m => m.created_seq <= through &&
        (v.initialThrough === undefined || (!m.deleted && m.created_seq <= v.initialThrough))) ?? null
      entry = { id: v.id, scope: v.scope, boundary, unreadAtEntry: v.unreadAtEntry,
        firstUnread,
        needsOlder: v.initialThrough !== undefined ? !firstUnread && through < v.initialThrough :
          !v.firstUnread && v.unreadAtEntry !== null && v.unreadAtEntry > 0 && (rows.length === 0 || through < rows[0].created_seq) }
    }
    return { generation: c?.token ?? null, asOfSeq: c?.aggregate?.as_of_seq ?? null, unreadCount: c && !c.archived ? aggregateCount(id, c) : null, mentionUnreadCount: c && !c.archived ? aggregateCount(id, c, true) : null, main: c ? scopeSnapshot(id, c, null) : { position: null, unreadCount: null, mentionUnreadCount: null, stopped: false, error: false },
      topics: Object.fromEntries(c ? [...c.topics.keys()].map(t => [t, scopeSnapshot(id, c, t, topicRecords.get(t) ?? [])]) : []),
      entry, stopped: c?.stopped ?? false, error: c?.error ?? false }
  }
  function scopeSnapshot(id: string, c: Channel, topic: string | null, records?: Iterable<UnreadRecord>) {
    const s = getScope(c, topic)
    return { position: s.baseline ? s.position : null, unreadCount: c.archived ? null : count(id, c, topic, records), mentionUnreadCount: c.archived ? null : count(id, c, topic, records, true), stopped: s.stopped || s.recovery?.stopped === true, error: s.error || s.recovery !== undefined }
  }
  function leave(id?: symbol) {
    if (!visit || (id !== undefined && visit.id !== id)) return
    const channel = visit.scope.channel
    if (channelAccess.isRevoked(channel)) { visit = undefined; notify(channel); return }
    const c = getChannel(channel)
    fence(channel, c); prune(c); notify(channel)
    if (!c.stopped) {
      // fence() drops in-flight and scheduled list retries for this Channel; restart any recovery they owned.
      if (c.error || c.requiredAfter > 0 || !c.main.baseline || listNeedsRecovery(c)) void refresh()
      for (const [topic, s] of c.topics) if (!s.stopped && needsRecovery(c, s) &&
        !c.summaryReads.has(topic) && !c.summaryTimers.has(topic)) void refreshTopic(channel, topic)
    }
  }
  function subscribe(listener: () => void, channel?: string): () => void {
    if (channel !== undefined) {
      let set = channelListeners.get(channel)
      if (!set) channelListeners.set(channel, set = new Set())
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set?.size === 0) channelListeners.delete(channel)
      }
    }
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }
  function acceptListBaseline(row: UnreadChannel) {
    if (!completeCountFields(row) || channelAccess.isRevoked(row.id)) return
    const c = getChannel(row.id)
    if (c.stopped) return
    c.archived = row.archived
    acceptScope(c.main, mainBaseline(row))
    c.aggregate = chooseChannelBaseline(c.aggregate, row); c.error = false; c.heldPositions.clear(); prune(c)
  }
  if (active()) { reconcile(); void refresh() }
  return {
    subscribe,
    heldReadPosition(id: string, topic: string | null) {
      const c = channels.get(id)
      if (topic === null) return c?.main.position
      return c?.heldPositions.get(topic) ?? c?.topics.get(topic)?.position
    },
    activityWatermark: (id: string) => channels.get(id)?.aggregate?.as_of_seq,
    activityMainCoverage(id: string) {
      const c = channels.get(id), row = c?.aggregate
      if (!c || !row || !completeCountFields(row)) return -1
      if (c.archived) return row.read_seq
      const ack = c.mainReadAck, state = sync.get()
      if (!ack || !active() || !state.connected || !state.channels[id]?.subscription?.confirmed ||
        ack.token !== c.token || ack.historyEpoch !== state.historyEpoch || ack.session !== session ||
        ack.connection !== state.connection || listNeedsRecovery(c) ||
        aggregateCount(id, c) === null || aggregateCount(id, c, true) === null) return row.read_seq
      return Math.max(row.read_seq, ack.readSeq)
    },
    activityCoversListBaseline(row: UnreadChannel) {
      const c = channels.get(row.id)
      if (!c || !watched(row.id)) return true
      const main = chooseBaseline(c.main.baseline, mainBaseline(row))
      return main.asOfSeq >= c.requiredBase && Math.max(c.aggregate?.as_of_seq ?? 0, row.as_of_seq) >= c.requiredBase &&
        main.readSeq >= Math.max(c.main.position, c.main.requiredPosition)
    },
    activitySnapshot(rows: UnreadChannel[]) {
      if (!active()) return
      const blocked = visitBlocked()
      const ids = new Set(rows.map(r => r.id))
      for (const [id, c] of channels) {
        if (ids.has(id)) continue
        // An ordinary-list omission can be archive. Keep its access lifetime and suppress its badges.
        if (c.archived !== undefined) c.archived = true
        else if (!watched(id) && !options.isDm?.(id)) { fence(id, c); channels.delete(id) }
      }
      rows.forEach(acceptListBaseline)
      if (!resolveBoundary() && blocked && visit) enqueue(visit)
      notify()
    },
    activityArchivedSnapshot(rows: UnreadChannel[]) {
      if (!active() || rows.length === 0) return
      const blocked = visitBlocked()
      rows.forEach(acceptListBaseline)
      if (!resolveBoundary() && blocked && visit) enqueue(visit)
      notify(rows.map(row => row.id))
    },
    activityArchive(id: string, archived: boolean) {
      if (!active() || channelAccess.isRevoked(id)) return
      const c = getChannel(id)
      if (c.stopped || c.archived === archived) return
      c.archived = archived; notify(id)
    },
    activityDmSnapshot(row: Dm, replace: boolean) {
      if (!active() || channelAccess.isRevoked(row.id) || !completeCountFields(row) || sync.get().channels[row.id]?.state === 'unavailable') return
      const blocked = visitBlocked()
      let c = getChannel(row.id)
      if (c.stopped) return
      if (replace) { fence(row.id, c); channels.set(row.id, c = channelState()) }
      // The DM controller has already selected one atomic count/position tuple under its access fence.
      const baseline = { ...row, main_mention_unread_count: row.mention_unread_count }
      c.aggregate = baseline; acceptScope(c.main, mainBaseline(baseline))
      c.error = false; c.heldPositions.clear(); prune(c); collect(row.id, c)
      if (!resolveBoundary() && blocked && visit) enqueue(visit)
      notify(row.id)
    },
    activityReconcile() {
      for (const [id, c] of channels) if (!watched(id)) { fence(id, c); channels.set(id, { ...channelState(), archived: c.archived }) }
      notify()
    },
    activityAccess(id: string) {
      const c = channels.get(id)
      if (c) fence(id, c)
      channels.set(id, channelState()); notify(id)
    },
    activityRevoke(id: string) {
      const c = channels.get(id)
      if (c) fence(id, c)
      channels.delete(id); notify(id)
    },
    activityTopicCoverage(id: string, topic: string) {
      const c = channels.get(id), s = c?.topics.get(topic)
      return c && s && !needsRecovery(c, s) && !s.stopped ? s.baseline?.readSeq ?? -1 : -1
    },
    activityRead(id: string, topic: string | null, readSeq?: number, viaActivity = false) {
      if (topic === null) return
      if (!watched(id)) {
        const c = channels.get(id)
        const s = c?.topics.get(topic)
        if (!c || !s) return
        if (s.stopped || (readSeq !== undefined && readSeq <= (s.baseline?.readSeq ?? -1) && !needsRecovery(c, s))) return
        if (readSeq !== undefined && readSeq <= s.requiredPosition && s.recovery && !s.recovery.stopped) return
        const invalidatedAt = stampTopicEvidence()
        s.recovery = { invalidatedAt, after: readSeq === undefined ? invalidatedAt : s.recovery?.after ?? 0 }
        if (readSeq !== undefined) s.requiredPosition = Math.max(s.requiredPosition, readSeq)
        notify(id)
        return
      }
      const c = getChannel(id)
      const activityHeld = options.topics?.hasActivitySummary(id, topic)
      if (!c.topics.has(topic) && !activityHeld) return
      const s = getScope(c, topic)
      if (s.stopped || (readSeq !== undefined && readSeq <= (s.baseline?.readSeq ?? -1) && !needsRecovery(c, s))) return
      if (readSeq !== undefined && readSeq <= s.requiredPosition && s.recovery && !s.recovery.stopped) return
      const invalidatedAt = stampTopicEvidence()
      s.recovery = { invalidatedAt, after: readSeq === undefined ? invalidatedAt : s.recovery?.after ?? 0 }
      if (readSeq !== undefined) s.requiredPosition = Math.max(s.requiredPosition, readSeq)
      if (!viaActivity || !activityHeld) reconcileTopicSummary(id, c, topic, s, true)
      notify(id)
    },
    get(id: string) { let s = snapshots.get(id); if (!s) snapshots.set(id, s = snapshot(id)); return s },
    refresh: () => refresh(),
    seedMainEntry(id: string, readSeq: number, asOfSeq: number) {
      if (watched(id)) getChannel(id).initialMainEntry = { readSeq, asOfSeq }
    },
    async enter(scope: UnreadScope) {
      leave()
      if (!active() || channelAccess.isRevoked(scope.channel) || !sync.get().channels[scope.channel]?.watched || sync.get().channels[scope.channel]?.state === 'unavailable') return
      let c = getChannel(scope.channel)
      if (c.stopped) { fence(scope.channel, c); channels.set(scope.channel, c = channelState()); void refresh() }
      const s = getScope(c, scope.topicId), wasStopped = s.stopped || s.error || s.recovery !== undefined
      s.stopped = false; s.error = wasStopped
      if (s.recovery?.stopped) s.recovery.stopped = undefined
      visit = { id: Symbol(), scope: { ...scope }, boundary: null, unreadAtEntry: null, presented: new Set(), covered: [], needsPresentation: false }
      const id = visit.id
      collect(scope.channel, c); resolveBoundary(); notify(scope.channel)
      if (!s.baseline || s.baseline.asOfSeq < c.requiredBase || wasStopped) {
        if (scope.topicId === null) {
          if (!wasStopped && options.ensureList) void ensure()
          else void refresh()
        } else {
          clearTimeout(c.summaryTimers.get(scope.topicId))
          c.summaryTimers.delete(scope.topicId)
          void refreshTopic(scope.channel, scope.topicId)
        }
      }
      return id
    },
    leave,
    visibility(value: boolean) {
      visible = value
      if (visit && !channelAccess.isRevoked(visit.scope.channel)) {
        const c = getChannel(visit.scope.channel), s = getScope(c, visit.scope.topicId)
        if (!value) {
          stopScope(s); deadlines.cancel(visit.scope.channel)
          if (visit.boundary === null) { visit.presented.clear(); visit.covered = [] }
          else visit.needsPresentation = true
        }
        // Returning to a visible document needs a fresh row presentation intent.
        notify(visit.scope.channel)
      }
    },
    presented(id: symbol, seqs: number[]) {
      if (!visit || visit.id !== id || !isVisit(visit)) return
      const c = getChannel(visit.scope.channel)
      for (const seq of seqs) {
        const m = c.records.get(seq)
        if (m && inScope(m, visit.scope)) visit.presented.add(seq)
      }
      while (visit.presented.size > UNREAD_RECORD_LIMIT) visit.presented.delete(visit.presented.values().next().value!)
      recordVisitCoverage(visit)
      if (seqs.length > 0) visit.needsPresentation = false
      enqueue(visit)
    },
    replaceSession() { session++; reset() },
    close() { closed = true; stopAccess(); unsubscribe(); unsubscribeTopics?.(); unsubscribeSummaries?.(); reset(); listeners.clear(); channelListeners.clear() },
  }
}
export type Unread = ReturnType<typeof createUnread>
