import { newerMentionResponse, rememberIdentityResponse } from './identity-order'
import type { ActivityNotice } from './activity'
import { createChannelAccess, type ChannelAccess } from './channel-access'
import {
  createComposerDrafts,
  type ChannelComposerState,
  type ComposerTarget,
  type TopicComposerState,
} from './composer-drafts'
import type { DraftStore } from './drafts'
import * as api from './api'
import { createRequestDeadlines } from './request-deadlines'
import type { ListMessagesQuery, Message, MessagePage, ReactionResponse, Result, SendMessageRequest } from './api'
import { connectRealtime, type Connection, type RealtimeHandlers } from './realtime'
import { createCore, inputMessages } from '#sync-core'
import { accessOutcome, syncDelay } from './core-wasm'
import { clearMessageFormatCache, clearMessageFormatCacheForDeletedBodies, discardPendingMessageFormats } from './message-format'
import { messageBodyError, topicNameError } from './message-rules'
import { createSendObservers, type SendObserver, type SubmitReceipt } from './send-observers'
import type { SyncCore } from './protocol-types'
import type { AccessLifetime, ChannelState, Effect, HistoryObservation, HistoryObservationResult, Input, MoveVersion, ReactionUpdates } from './protocol-types'

export { foldTopicName, MESSAGE_BODY_MAX, messageBodyError, TOPIC_NAME_MAX, topicNameError } from './message-rules'
export type { ChannelComposerState, TopicComposerState }

export type TimelineApi = {
  listChannelEvents(channel: string, query: api.ListChannelEventsQuery, signal?: AbortSignal): Promise<Result<api.ChannelEventPage>>
  listMessages(channel: string, query?: ListMessagesQuery, signal?: AbortSignal): Promise<Result<MessagePage>>
  sendMessage(channel: string, body: SendMessageRequest): Promise<Result<Message>>
}
export const timelineApi = (organizationId: string): TimelineApi => ({
  listChannelEvents: (channel, query, signal) => api.listChannelEvents(organizationId, channel, query, undefined, signal),
  listMessages: (channel, query, signal) => api.listMessages(organizationId, channel, query, undefined, signal),
  sendMessage: (channel, body) => api.sendMessage(organizationId, channel, body),
})
type Wait = Extract<Effect, { type: 'wait' }>
type SyncAccessSource = { close(): Promise<void>; unavailable(): Promise<void> }
export type SyncOptions = {
  selfId: string
  accountSignal?: AbortSignal
  drafts?: DraftStore
  organizationId?: string
  checkMembership?: () => Promise<Result<unknown>>
  api?: TimelineApi
  connect?: (handlers: RealtimeHandlers) => Connection
  connectGate?: Promise<void>
  newId?: () => string
  onSessionEnded?: () => void
  onAmbiguousChannelLoss?: (channel: string) => void
  reportSyncAccess?: (result: Result<unknown>, source?: SyncAccessSource) => void
  reportOrganizationUnavailable?: (apply: () => Promise<void>) => void
  onSendResponse?: (channel: string, result: Result<Message>) => void
  graceMs?: number
  delay?: (attempt: number) => number
  random?: () => number
  requestTimeoutMs?: number
  channelAccess?: ChannelAccess
  schedule?: (fn: () => void, ms: number, effect: Wait) => unknown
  cancel?: (handle: unknown) => void
}
export type PendingMessageState = {
  clientMessageId: string
  body: string
  topicName?: string
  topicId?: string
  replyTo?: string
  replyRootId?: string
  status: 'sending' | 'throttled' | 'failed'
  retryable: boolean
  failureCode?: string
}
export type TimelineState = {
  status: 'loading' | 'ready' | 'unavailable' | 'error'
  messages: Message[]
  oldestSeq?: number | null
  pending: PendingMessageState[]
  hasOlder: boolean
  loadingOlder: boolean
  olderError: boolean
}

export type LoadOlderOptions = {
  readonly shouldPublishError?: () => boolean
}

type SyncListener = (changedChannels: ReadonlySet<string>, records?: ReadonlyMap<string, Message[]>,
  moves?: readonly MoveVersion[], reactionUpdates?: ReactionUpdates, mutations?: ReadonlySet<string>) => void

/** One controller per signed-in session; subscribers only observe, never control its lifetime. */
export function createSync(options: SyncOptions) {
  const transport = options.api ?? timelineApi(options.organizationId ?? '')
  const connect = options.connect ?? (handlers => connectRealtime(handlers, undefined, options.organizationId))
  const newId = options.newId ?? (() => crypto.randomUUID())
  const fillDelay = options.delay ?? (attempt => syncDelay('fill_backoff', attempt))
  const random = options.random ?? Math.random
  const schedule = options.schedule ?? ((fn, ms) => setTimeout(fn, ms))
  const cancel = options.cancel ?? (handle => clearTimeout(handle as ReturnType<typeof setTimeout>))
  const reportOrganizationUnavailable = options.reportOrganizationUnavailable ?? (apply => { void apply() })
  const reportAccess: NonNullable<SyncOptions['reportSyncAccess']> = options.reportSyncAccess ?? ((result, source) => {
    if (result.ok) return
    const outcome = accessOutcome('organization', state.running ? 'current' : 'retired_organization', api.normalizedFailure(result))
    if (outcome === 'account_ended') {
      void (source?.close() ?? dispatch({ type: 'stop' }))
      if (state.session !== 'sign_in_required') options.onSessionEnded?.()
    } else if (outcome === 'organization_unavailable') {
      void (source?.unavailable() ?? dispatch({ type: 'organization_unavailable' }))
    }
  })
  const core = createCore(options.selfId)
  const channelAccess = options.channelAccess ?? createChannelAccess()
  let state = core.get()
  let sessionEpoch = 0
  let socket: { id: number; transport: Connection } | undefined
  const timers = new Map<number, unknown>()
  const requests = createRequestDeadlines()
  const sendObservers = createSendObservers()
  const noticeListeners = new Set<(notice: ActivityNotice, connection: number) => void>()
  const inputListeners = new Set<(input: Input, result: ReturnType<SyncCore['step']>, previous: ReturnType<SyncCore['get']>) => void>()
  const listeners = new Set<SyncListener>()
  const viewports = new Map<string, Set<{ retire(): void; records(messages: Message[]): void }>>()
  function retireViewports(channel: string) {
    viewports.get(channel)?.forEach(viewport => viewport.retire())
  }
  const channelListeners = new Map<string, Set<() => void>>()
  const timelines = new Map<string, ReturnType<typeof timeline>>()
  const olderErrors = new Set<string>()
  const olderErrorGuards = new Map<number, () => boolean>()
  const windowEpochs = new Map<string, number>()
  const pendingTopics = new Map<string, string>()
  const composerDrafts = createComposerDrafts({
    organizationId: options.organizationId,
    drafts: options.drafts,
  })
  const sendAccessSource = {
    close: () => dispatch({ type: 'account_ended' }),
    unavailable: () => dispatch({ type: 'organization_unavailable' }),
  }
  const replyKey = (channel: string, replyRootId: string, topicId: string | null) =>
    JSON.stringify([channel, topicId, replyRootId])
  function putOlderError(channel: string, value: boolean): boolean {
    if (olderErrors.has(channel) === value) return false
    if (value) olderErrors.add(channel)
    else olderErrors.delete(channel)
    return true
  }
  function clearOlderError(channel: string, prev: ChannelState | undefined, next: ChannelState | undefined): boolean {
    return ((prev?.older === undefined && next?.older !== undefined) ||
      !next?.watched || next.state === 'unavailable' || next.cursor === null || !next.hasOlder) &&
      putOlderError(channel, false)
  }

  function dispatch(input: Input, observe?: (result: ReturnType<SyncCore['step']>) => void): Promise<void> {
    if ((input.type === 'event' || input.type === 'socket_frame') && input.event.type === 'message') {
      const channel = 'message' in input.event ? input.event.message.channel_id : input.event.channel_id
      if (channelAccess.isRevoked(channel)) return Promise.resolve()
    }
    if ((input.type === 'event' || input.type === 'socket_frame') && input.event.type === 'message' && 'message' in input.event) rememberIdentityResponse(input.event.message)
    else if (input.type === 'history_result' || input.type === 'events_result') rememberIdentityResponse(input.page)
    else if (input.type === 'settle_history') rememberIdentityResponse(input.messages)
    if (inputMessages(input).some(message => newerMentionResponse(state.channels[message.channel_id]?.messages ?? [], message)))
      input = { ...input, refreshMentionNames: true }
    const previous = state
    if (input.type === 'session_start' || input.type === 'session_replaced') sessionEpoch++
    if (input.type === 'unwatch') {
      retireViewports(input.channel)
      sendObservers.closeChannel(input.channel)
    }
    if (input.type === 'stop') {
      composerDrafts.detachSubmitted((channel, id) => {
        const request = previous.channels[channel]?.pending.find(p => p.clientMessageId === id)?.request
        return request !== undefined && core.canDetachSend(request)
      })
    }
    const previousRequest = input.type === 'history_failed' ? core.request(input.request) : undefined
    const result = core.step(input)
    state = core.get()
    if (state.historyEpoch !== previous.historyEpoch) clearMessageFormatCache()
    else {
      if (result.deletedBodies) clearMessageFormatCacheForDeletedBodies(result.deletedBodies, result.learnedDeletion === true)
      const confirmed = result.sendTransitions?.flatMap(t => t.confirmation === 'confirmed' ? [t.client_message_id] : [])
      if (confirmed?.length) discardPendingMessageFormats(confirmed)
    }
    if (input.type === 'session_start' || input.type === 'session_replaced' || input.type === 'stop') {
      for (const channel of Object.keys(previous.channels)) channelAccess.setUnavailable(channel, false)
    }
    for (const channel of result.changedChannels) {
      channelAccess.setUnavailable(channel, state.channels[channel]?.state === 'unavailable')
    }
    observe?.(result)
    if (input.type === 'observe_history_generation' &&
      (input.result.kind === 'prefetched' || result.historyObservation === 'ignored' || result.historyObservation === 'stale')) {
      return Promise.resolve()
    }
    if (input.type === 'socket_frame') {
      const delivery = result.socketDelivery
      if (delivery?.type === 'activity') {
        // Rust classified this validated frame. Forward the original payload.
        const notice = input.event as ActivityNotice
        const connection = input.connection
        noticeListeners.forEach(l => l(notice, connection))
        return Promise.resolve()
      }
      // Input observers still receive the attributed event or abnormal close.
      if (delivery?.type === 'sync') {
        input = { ...input, type: 'event', subscription: delivery.subscription }
      } else {
        const close = result.effects.find(e => e.type === 'close_connection')
        if (!close) return Promise.resolve()
        if ((input.event.type === 'channel_access_lost' ||
          (input.event.type === 'error' && input.event.code === 'channel_not_found')) && input.event.channel_id) {
          options.onAmbiguousChannelLoss?.(input.event.channel_id)
        }
        input = { type: 'socket_closed', connection: close.connection, code: 1006 }
      }
    }
    const extraChanged = new Set<string>()
    let notifyChangedComposers: (() => void) | undefined
    if (input.type === 'session_start' || input.type === 'session_replaced' || input.type === 'stop') {
      clearMessageFormatCache()
      for (const channel of olderErrors) extraChanged.add(channel)
      olderErrors.clear()
      olderErrorGuards.clear()
      windowEpochs.clear()
      pendingTopics.clear()
      notifyChangedComposers = composerDrafts.resetSession(input.type === 'stop' ? 'stop' : 'start')
    } else {
      if (input.type === 'history_result' || input.type === 'drop_request') {
        olderErrorGuards.delete(input.request)
      }
      if (input.type === 'history_failed') {
        const req = previousRequest
        const guard = olderErrorGuards.get(input.request)
        olderErrorGuards.delete(input.request)
        if (req?.type === 'history' && req.page === 'before' && !req.stale) {
          const next = state.channels[req.channel]
          if (guard?.() !== false && state.running && next && next.state !== 'unavailable' && putOlderError(req.channel, true)) {
            extraChanged.add(req.channel)
          }
        }
      }
      if (input.type === 'refresh' || input.type === 'channel_reset' || input.type === 'unwatch' || input.type === 'channel_unavailable') {
        windowEpochs.set(input.channel, (windowEpochs.get(input.channel) ?? 0) + 1)
      }
      for (const channel of result.changedChannels) {
        const before = previous.channels[channel], after = state.channels[channel]
        if (before?.latest !== after?.latest || (before?.cursor != null && after?.cursor === null)) {
          windowEpochs.set(channel, (windowEpochs.get(channel) ?? 0) + 1)
        }
        const activeIds = new Set(state.channels[channel]?.pending.map(p => p.clientMessageId) ?? [])
        for (const p of previous.channels[channel]?.pending ?? []) {
          if (!activeIds.has(p.clientMessageId)) {
            pendingTopics.delete(p.clientMessageId)
            composerDrafts.dropSubmitted(p.clientMessageId)
          }
        }
        if (clearOlderError(channel, previous.channels[channel], state.channels[channel])) {
          extraChanged.add(channel)
        }
      }
    }
    for (const [channel, listeners] of viewports) {
      const before = previous.channels[channel], after = state.channels[channel]
      if (state.historyEpoch !== previous.historyEpoch || input.type === 'session_replaced' || state.running !== previous.running ||
          state.organization !== previous.organization || after?.state === 'unavailable' ||
          (before?.cursor != null && after?.cursor === null)) retireViewports(channel)
      const records = result.records.get(channel)
      if (records) {
        const arrivals = records.filter(message => message.version === message.created_seq &&
          message.created_seq > (before?.cursor ?? Infinity))
        listeners.forEach(listener => listener.records(arrivals))
      }
    }
    if (result.sendTransitions) sendObservers.publish(result.sendTransitions, channelAccess.isBlocked)
    if (result.stateChanged) {
      let mutations: Set<string> | undefined
      if (input.type === 'history_result' || input.type === 'settle_history') {
        for (const records of result.records.values()) for (const message of records) if (message.deleted) {
          ;(mutations ??= new Set()).add(message.id)
        }
      } else {
        const events = input.type === 'event' ? [input.event] : input.type === 'events_result' ? input.page.events : []
        for (const event of events) if (event.type === 'message' && 'message' in event && (event.kind !== 'create' || event.message.deleted)) {
          ;(mutations ??= new Set()).add(event.message.id)
        }
      }
      listeners.forEach(l => l(result.changedChannels, result.records, result.moves, result.reactionUpdates, mutations))
    }
    for (const channel of result.changedChannels) {
      channelListeners.get(channel)?.forEach(l => l())
    }
    for (const channel of extraChanged) {
      if (!result.changedChannels.has(channel)) channelListeners.get(channel)?.forEach(l => l())
    }
    notifyChangedComposers?.()
    inputListeners.forEach(listener => listener(input, result, previous))
    return Promise.all(result.effects.map(execute)).then(() => {})
  }

  function dispatchObservation(input: Extract<Input, { type: 'history_generation' | 'observe_history_generation' }>) {
    let decision: HistoryObservationResult | undefined
    void dispatch(input, result => { decision = result.historyObservation })
    return decision
  }

  function settleHistory(channel: string, messages: Message[], observedSeq?: number,
    observe?: (result: ReturnType<SyncCore['step']>) => void) {
    if (channelAccess.isRevoked(channel)) return Promise.resolve()
    return dispatch({ type: 'settle_history', channel, messages, observed_seq: observedSeq }, observe)
  }

  async function request<T>(run: () => Promise<Result<T>>): Promise<Result<T>> {
    const deadline = requests.start<Result<T>>({ ok: false, kind: 'network' }, { timeoutMs: options.requestTimeoutMs ?? 30_000 })
    try {
      return await Promise.race([run(), deadline.until])
    } catch { return { ok: false, kind: 'network' } }
    finally { deadline.clear() }
  }

  async function executeSend(effect: Extract<Effect, { type: 'send' }>) {
    const { channel, id, client_message_id } = effect
    if (channelAccess.isRevoked(channel)) return dispatch({ type: 'drop_request', request: id })
    const accessGen = channelAccess.generation(channel)
    const epoch = sessionEpoch
    const deadline = requests.start<void>(undefined, {
      timeoutMs: options.requestTimeoutMs ?? 30_000,
      onTimeout() {
        composerDrafts.dropSubmitted(client_message_id)
        if (!options.accountSignal?.aborted && channelAccess.isCurrent(channel, accessGen)) void dispatch({ type: 'send_deadline', request: id })
        else void dispatch({ type: 'drop_request', request: id })
      },
    })
    const completion = (async () => {
      let result: Result<Message>
      try {
        result = await transport.sendMessage(channel, {
          history_generation: effect.history_generation, client_message_id, body: effect.body,
          ...(effect.reply_to ? { reply_to: effect.reply_to } : {}),
          ...(effect.topic_name ? { topic_name: effect.topic_name } : {}),
        })
      } catch { result = { ok: false, kind: 'network' } }
      deadline.clear()
      if (epoch !== sessionEpoch) return
      if (options.accountSignal?.aborted) return dispatch({ type: 'drop_request', request: id })
      composerDrafts.observeSendResult(client_message_id, result)
      if (!result.ok && result.kind === 'http' && result.status === 401) {
        reportAccess(result, sendAccessSource)
        return dispatch({ type: 'drop_request', request: id })
      }
      if (!channelAccess.isCurrent(channel, accessGen)) return dispatch({ type: 'drop_request', request: id })
      const attempt = core.request(id)
      if (attempt?.type !== 'send') return
      if (!attempt.stale) {
        if (api.isOrganizationUnavailable(result)) {
          reportAccess(result, sendAccessSource)
        }
        if (!attempt.timed_out) options.onSendResponse?.(channel, result)
      }
      return dispatch(result.ok ? { type: 'ack', request: id, message: result.data }
        : { type: 'send_failed', request: id, retryAfterMs: result.retryAfterMs, ...api.normalizedFailure(result) })
    })()
    try { await Promise.race([completion, deadline.until]) }
    finally { deadline.clear() }
  }

  async function execute(effect: Effect): Promise<void> {
    switch (effect.type) {
      case 'connect': {
        if (options.connectGate) {
          const epoch = sessionEpoch
          await options.connectGate
          if (epoch !== sessionEpoch || !state.running || state.connection !== effect.id || state.organization !== 'available') break
        }
        socket?.transport.close()
        try {
          let opened = false
          const transport = connect({
            onReady: () => { opened = true; void dispatch({ type: 'connection_ready', connection: effect.id }) },
            onEvent: event => { void dispatch({ type: 'socket_frame', connection: effect.id, event }) },
            onClose: code => {
              // A browser cannot see a rejected upgrade response.
              void dispatch({ type: 'socket_disconnected', connection: effect.id, code, opened,
                opaque: options.checkMembership !== undefined })
            },
          })
          socket = { id: effect.id, transport }
        } catch { void dispatch({ type: 'socket_closed', connection: effect.id, code: 1006 }) }
        break
      }
      case 'check_membership': {
        // The opaque flag mirrors checkMembership, so the core requests a probe only when the option is set.
        if (!options.checkMembership) break
        const result = await request(options.checkMembership)
        await dispatch({ type: 'membership_checked', connection: effect.connection,
          ...(result.ok ? {} : api.normalizedFailure(result)) })
        break
      }
      case 'report_organization_unavailable': {
        reportOrganizationUnavailable(() => dispatch(effect.socket
          ? { type: 'socket_closed', ...effect.socket }
          : { type: 'organization_unavailable' }))
        break
      }
      case 'close':
        socket?.transport.close(); socket = undefined
        requests.cancel()
        break
      case 'close_connection':
        if (socket?.id === effect.connection) socket.transport.close()
        break
      case 'subscribe':
      case 'unsubscribe':
        try {
          if (effect.type === 'subscribe' && socket) {
            core.subscribeIssued(socket.id, effect.channel, effect.id)
          }
          socket?.transport.send(effect.type === 'subscribe'
            ? { type: 'subscribe', channel_id: effect.channel, after_seq: effect.after_seq, history_generation: effect.history_generation }
            : { type: 'unsubscribe', channel_id: effect.channel })
        } catch {
          if (state.connection !== null) void dispatch({ type: 'socket_closed', connection: state.connection, code: 1006 })
        }
        break
      case 'fetch_history': {
        if (channelAccess.isRevoked(effect.channel)) {
          await dispatch({ type: 'drop_request', request: effect.id })
          break
        }
        const accessGen = channelAccess.generation(effect.channel)
        if (effect.page === 'after') {
          const result = await request(() => transport.listChannelEvents(effect.channel, { after_seq: effect.seq!, history_generation: effect.history_generation }))
          if (!channelAccess.isCurrent(effect.channel, accessGen)) {
            if (!result.ok) reportAccess(result)
            await dispatch({ type: 'drop_request', request: effect.id })
            break
          }
          await dispatch(result.ok ? { type: 'events_result', request: effect.id, page: result.data }
            : { type: 'history_failed', request: effect.id, ...api.normalizedFailure(result) })
          break
        }
        const query = { before_seq: effect.seq, as_of_seq: effect.as_of_seq, history_generation: effect.history_generation }
        const result = await request(() => effect.page === 'latest'
          ? transport.listMessages(effect.channel, { history_generation: effect.history_generation }) : transport.listMessages(effect.channel, query))
        const earlyReplaced = effect.page === 'latest' && !channelAccess.isRevoked(effect.channel) &&
          state.channels[effect.channel]?.cursor === null && state.channels[effect.channel]?.latest === effect.id
        if (!channelAccess.isCurrent(effect.channel, accessGen) && !earlyReplaced) {
          if (!result.ok) reportAccess(result)
          await dispatch({ type: 'drop_request', request: effect.id })
          break
        }
        await dispatch(result.ok ? { type: 'history_result', request: effect.id, page: result.data }
          : { type: 'history_failed', request: effect.id, ...api.normalizedFailure(result) })
        break
      }
      case 'send': await executeSend(effect); break
      case 'wait': {
        const ms = effect.purpose === 'send_retry' ? syncDelay(effect.purpose, 0, effect.delayMs)
          : effect.purpose === 'reorder_grace' ? syncDelay(effect.purpose, effect.attempt, options.graceMs ?? 100)
          : effect.purpose === 'reconnect_backoff' ? syncDelay(effect.purpose, effect.attempt, random())
          : fillDelay(effect.attempt)
        // Browser timers overflow above signed 32-bit milliseconds; split long waits to avoid an early send.
        const arm = (remaining: number) => {
          const chunk = Math.min(remaining, 2_147_483_647)
          timers.set(effect.id, schedule(() => {
            if (!core.timer(effect.id)) return
            if (remaining > chunk) { arm(remaining - chunk); return }
            timers.delete(effect.id)
            void dispatch({ type: 'timer_elapsed', id: effect.id })
          }, chunk, effect))
        }
        arm(ms)
        break
      }
      case 'cancel_timer':
        if (timers.has(effect.id)) { cancel(timers.get(effect.id)); timers.delete(effect.id) }
        break
      case 'sign_in': options.onSessionEnded?.(); break
    }
  }

  function timeline(channel: string) {
    let snapshot: TimelineState
    let last: ChannelState | undefined | null = null
    let lastOlderError: boolean | null = null
    let lastRevoked: boolean | null = null
    const topicComposers = new Map<string, ReturnType<typeof createTopicComposer>>()
    const replyComposers = new Map<string, ReturnType<typeof createReplyComposer>>()
    const listeners = new Set<() => void>()
    channelListeners.set(channel, listeners)
    const channelTarget: ComposerTarget = { channelId: channel }
    const canSend = () =>
      state.running && state.organization !== 'unavailable' &&
      !channelAccess.isRevoked(channel) && state.channels[channel]?.state !== 'unavailable'
    function restorePending(target: ComposerTarget, clientMessageId: string): boolean {
      if (!state.running) return false
      const p = state.channels[channel]?.pending.find(entry => entry.clientMessageId === clientMessageId)
      if (p?.state !== 'failed') return false
      composerDrafts.restoreFailed(target, p.body, p.topic_name)
      void dispatch({ type: 'user_discard', channel, clientMessageId })
      return true
    }
    function enqueue(
      body: string,
      target: Pick<SendMessageRequest, 'reply_to' | 'topic_name'> & { replyRootId?: string } = {},
      restore?: () => void,
      originTopicId?: string,
      observer?: SendObserver,
    ): { receipt: SubmitReceipt; completion: Promise<void> } | undefined {
      if (!body.trim() || messageBodyError(body) !== null || !canSend()) return
      if (target.topic_name !== undefined && target.topic_name !== null && topicNameError(target.topic_name) !== null) {
        return
      }
      const clientMessageId = newId()
      if (state.channels[channel]?.pending.some(p => p.clientMessageId === clientMessageId)) return
      if (restore) composerDrafts.trackSubmitted(clientMessageId, channel, restore)
      if (originTopicId) pendingTopics.set(clientMessageId, originTopicId)
      const dispose = observer ? sendObservers.watch(channel, clientMessageId, observer) : () => {}
      let accepted = false
      const completion = dispatch({ type: 'user_send', channel, clientMessageId, body, ...target }, result => {
        accepted = result.sendTransitions?.some(delta => delta.admission === 'awaiting') === true
      })
      if (!accepted) {
        dispose()
        composerDrafts.dropSubmitted(clientMessageId)
        pendingTopics.delete(clientMessageId)
      }
      return { receipt: accepted ? { status: 'queued', client_message_id: clientMessageId, dispose } : { status: 'locally_rejected' }, completion }
    }
    async function send(body: string, target?: Parameters<typeof enqueue>[1], restore?: () => void, originTopicId?: string) {
      const queued = enqueue(body, target, restore, originTopicId)
      await queued?.completion
      return queued?.receipt.status === 'queued'
    }
    function sendObserved(body: string, observer: SendObserver, target?: Parameters<typeof enqueue>[1], restore?: () => void, originTopicId?: string): SubmitReceipt {
      return enqueue(body, target, restore, originTopicId, observer)?.receipt ?? { status: 'locally_rejected' }
    }
    function draftSubmitters<Args extends unknown[]>(target: ComposerTarget, getIntent: (...args: Args) => {
      sendTarget: NonNullable<Parameters<typeof enqueue>[1]>
      topicName?: { value: string; required: boolean }
    }) {
      const origin = target.topicId ?? undefined
      return {
        submit(...args: Args) {
          const { sendTarget, topicName } = getIntent(...args)
          return composerDrafts.submit({ target, canSend, topicName, send: (body, restore) => send(body, sendTarget, restore, origin) })
        },
        submitObserved(observer: SendObserver, ...args: Args) {
          const { sendTarget, topicName } = getIntent(...args)
          return composerDrafts.submitObserved({ target, canSend, topicName, send: (body, restore) => sendObserved(body, observer, sendTarget, restore, origin) })
        },
      }
    }
    function createTopicComposer(topicId: string) {
      const target: ComposerTarget = { channelId: channel, topicId }
      return {
        get: (): TopicComposerState => composerDrafts.getScoped(target),
        subscribe: (listener: () => void) => composerDrafts.subscribe(target, listener),
        setDraft: (draft: string) => composerDrafts.setDraft(target, draft),
        ...draftSubmitters(target, (topicName: string) => ({
          topicName: { value: topicName, required: true }, sendTarget: { topic_name: topicName },
        })),
        restore: (clientMessageId: string): boolean => restorePending(target, clientMessageId),
      }
    }
    function createReplyComposer(replyRootId: string, topicId: string | null) {
      const target: ComposerTarget = { channelId: channel, topicId, replyRootId }
      return {
        get: (): TopicComposerState => composerDrafts.getScoped(target),
        subscribe: (listener: () => void) => composerDrafts.subscribe(target, listener),
        setDraft: (draft: string) => composerDrafts.setDraft(target, draft),
        ...draftSubmitters(target, (replyTo: string = replyRootId) => ({ sendTarget: { reply_to: replyTo, replyRootId } })),
        retry(clientMessageId: string): Promise<void> {
          const p = state.channels[channel]?.pending.find(entry => entry.clientMessageId === clientMessageId)
          if (!p?.reply_to) return Promise.resolve()
          return dispatch({ type: 'user_retry', channel, clientMessageId })
        },
        restore: (clientMessageId: string): boolean => restorePending(target, clientMessageId),
        migrateDraftFrom(fromReplyRootId: string, fromTopicId: string | null = null): void {
          composerDrafts.migrateReplyDraft(channel, fromReplyRootId, fromTopicId, replyRootId, topicId)
        },
        reconcileDrafts(): void {
          composerDrafts.reconcileReplyDrafts(channel, replyRootId, topicId)
        },
      }
    }
    return {
      get(): TimelineState {
        const c = state.channels[channel]
        const olderError = olderErrors.has(channel)
        const revoked = channelAccess.isRevoked(channel)
        if (last === c && lastOlderError === olderError && lastRevoked === revoked) return snapshot
        last = c
        lastOlderError = olderError
        lastRevoked = revoked
        snapshot = {
          // Content visibility depends on the base; subscription confirmation drives the separate live indicator.
          status: c?.state === 'unavailable' ? 'unavailable' : c?.historyError ? 'error' : c && c.cursor !== null ? 'ready' : 'loading',
          messages: revoked ? [] : (c?.messages ?? []).filter(message => !message.deleted),
          oldestSeq: revoked ? null : (c?.messages[0]?.created_seq ?? null),
          pending: (c?.pending ?? []).map(p => ({
            clientMessageId: p.clientMessageId,
            body: p.body,
            ...(p.topic_name ? { topicName: p.topic_name } : {}),
            ...(pendingTopics.get(p.clientMessageId) ? { topicId: pendingTopics.get(p.clientMessageId) } : {}),
            ...(p.reply_to ? { replyTo: p.reply_to, replyRootId: p.replyRootId } : {}),
            status: p.state === 'sending' || p.state === 'throttled' ? p.state : 'failed',
            retryable: p.state !== 'failed',
            failureCode: p.failureCode,
          })),
          hasOlder: revoked ? false : c?.hasOlder ?? false,
          loadingOlder: revoked ? false : c?.older !== undefined,
          olderError: revoked ? false : olderError,
        }
        return snapshot
      },
      subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
      composer: {
        get: (): ChannelComposerState => composerDrafts.getChannel(channel),
        subscribe: (listener: () => void) => composerDrafts.subscribe(channelTarget, listener),
      },
      observeViewport(retire: () => void, records: (messages: Message[]) => void) {
        let listeners = viewports.get(channel)
        if (!listeners) viewports.set(channel, listeners = new Set())
        const viewport = { retire, records }
        listeners.add(viewport)
        return () => {
          listeners.delete(viewport)
          if (listeners.size === 0) viewports.delete(channel)
        }
      },
      windowGeneration(): string {
        const c = state.channels[channel]
        return `${sessionEpoch}:${state.historyEpoch}:${channelAccess.generation(channel)}:${c?.versionEpoch ?? 0}:${windowEpochs.get(channel) ?? 0}`
      },
      loadLatest: () => channelAccess.isRevoked(channel) ? Promise.resolve() : dispatch({ type: 'refresh', channel }),
      loadOlder: (loadOptions?: LoadOlderOptions) => {
        if (channelAccess.isRevoked(channel)) return Promise.resolve()
        if (!loadOptions?.shouldPublishError) return dispatch({ type: 'load_older', channel })
        return dispatch({ type: 'load_older', channel }, result => {
          const historyEffect = result.effects.find(
            (e): e is Extract<Effect, { type: 'fetch_history' }> =>
              e.type === 'fetch_history' && e.channel === channel && e.page === 'before',
          )
          if (historyEffect) olderErrorGuards.set(historyEffect.id, loadOptions.shouldPublishError!)
        })
      },
      setDraft: (draft: string) => composerDrafts.setDraft(channelTarget, draft),
      setTopicDraft: (topicDraft: string) => composerDrafts.setTopicDraft(channel, topicDraft),
      ...draftSubmitters(channelTarget, () => {
        const topicName = composerDrafts.getChannel(channel).topicDraft
        return {
          topicName: { value: topicName, required: false },
          sendTarget: topicName ? { topic_name: topicName } : {},
        }
      }),
      send,
      sendObserved,
      retry: (clientMessageId: string) => dispatch({ type: 'user_retry', channel, clientMessageId }),
      restore: (clientMessageId: string): boolean => restorePending(channelTarget, clientMessageId),
      discard: (clientMessageId: string) => { void dispatch({ type: 'user_discard', channel, clientMessageId }) },
      topic(topicId: string) {
        let tc = topicComposers.get(topicId)
        if (!tc) { tc = createTopicComposer(topicId); topicComposers.set(topicId, tc) }
        return tc
      },
      reply(replyRootId: string, topicId: string | null = null) {
        const key = replyKey(channel, replyRootId, topicId)
        let rc = replyComposers.get(key)
        if (!rc) { rc = createReplyComposer(replyRootId, topicId); replyComposers.set(key, rc) }
        return rc
      },
    }
  }

  async function reactionBaselineStale(channel: string, observedSeq?: number, awaitBootstrap = true) {
    const bootstrapping = () => {
      const c = state.channels[channel]
      return c?.cursor === null && c.latest !== undefined && c.watched && c.state !== 'unavailable'
    }
    if (awaitBootstrap && bootstrapping()) {
      await new Promise<void>(resolve => {
        const check = () => {
          if (bootstrapping()) return
          listeners.delete(check)
          resolve()
        }
        listeners.add(check)
      })
    }
    return core.reactionBaselineStale(channel, observedSeq)
  }

  const stopAccess = channelAccess.subscribe(change => {
    if (change.kind === 'revoke') {
      retireViewports(change.channelId)
      sendObservers.closeChannel(change.channelId)
    }
    if (change.kind === 'grant' && change.wasRevoked && state.running && state.channels[change.channelId]) {
      void dispatch({ type: 'channel_reset', channel: change.channelId })
      return
    }
    channelListeners.get(change.channelId)?.forEach(l => l())
  })

  return {
    channelAccess,
    onInput(listener: (input: Input, result: ReturnType<SyncCore['step']>, previous: ReturnType<SyncCore['get']>) => void) { inputListeners.add(listener); return () => { inputListeners.delete(listener) } },
    onActivity(listener: (notice: ActivityNotice, connection: number) => void) { noticeListeners.add(listener); return () => { noticeListeners.delete(listener) } },
    get: () => state,
    reportAccess,
    request: (id: number) => core.request(id),
    requestCount: () => core.requestCount(),
    timer: (id: number) => core.timer(id),
    subscribe(listener: SyncListener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    start: () => dispatch({ type: 'session_start', selfId: options.selfId }),
    replaceSession(selfId: string) {
      if (!options.channelAccess) channelAccess.reset()
      return dispatch({ type: 'session_replaced', selfId })
    },
    async watch(channel: string) {
      if (channelAccess.isRevoked(channel)) {
        channelAccess.clearRevoked(channel)
        if (state.channels[channel]) await dispatch({ type: 'channel_reset', channel })
      }
      return dispatch({ type: 'watch', channel })
    },
    channelUnavailable: (channel: string) => dispatch({ type: 'channel_unavailable', channel }),
    async unwatch(channel: string) {
      const revoked = channelAccess.isRevoked(channel)
      await dispatch({ type: 'unwatch', channel })
      if (revoked) {
        if (state.channels[channel]) await dispatch({ type: 'channel_reset', channel })
        channelAccess.clearRevoked(channel)
      }
    },
    close() {
      stopAccess()
      if (!options.channelAccess) channelAccess.reset()
      return dispatch({ type: 'stop' })
    },
    unavailable: () => dispatch({ type: 'organization_unavailable' }),
    historyIssue: () => core.historyIssue(),
    observeHistoryResult(result: HistoryObservation, issue: number | undefined, lifetime: AccessLifetime) {
      return dispatchObservation({ type: 'observe_history_generation', issue, lifetime, result })
    },
    observeHistoryGeneration(generation?: string) {
      return dispatchObservation({ type: 'history_generation', generation }) !== 'reset'
    },
    reactionBaselineStale,
    messageKnownDeleted: (channel: string, messageId: string) => core.messageKnownDeleted(channel, messageId),
    applyReactionAck: (channel: string, response: ReactionResponse, issue: number, subscription: number) =>
      channelAccess.isRevoked(channel) ? Promise.resolve() : dispatch({ type: 'reaction_ack', channel, response, issue, subscription }),
    settleHistory,
    settleProjection(channel: string, messages: Message[], observedSeq: number) {
      // Send proof can cancel placement synchronously, before the projection has rows to receive these updates.
      let reactions: ReactionUpdates[string] = {}
      void settleHistory(channel, messages, observedSeq, result => { reactions = result.reactionUpdates?.[channel] ?? {} })
      return reactions
    },
    hasUnsavedChanges(): boolean {
      return composerDrafts.hasDrafts() || core.hasPending()
    },
    getTimeline(channel: string) {
      let t = timelines.get(channel)
      if (!t) { t = timeline(channel); timelines.set(channel, t) }
      return t
    },
  }
}
