import { completeCountFields } from './unread-counts'
import { createActivity, createActivityTarget, supersededRead, type ActivityTarget } from './activity'
import { createNavigationTargets } from './navigation-targets'
import { createSearchAnchor, SEARCH_WINDOW_LIMIT } from './search-anchor'
import { createDefaultSearchSource } from './search-source'
import * as api from './api'
import { createChannelAccess } from './channel-access'
import { createChannelCreation } from './channel-creation'
import { createChannelMembers } from './channel-members'
import type { MemberListAccess } from './members'
import { createChannels, markChannelsRead, markPerformance, STARTUP_MARKS, type ChannelsApi } from './channels'
import { accessOutcome } from './core-wasm'
import { createDms, dmsApi, type Dms, type DmsApi } from './dms'
import type { InitialTimeline } from './initial-timeline'
import type { startInitialSelection, StartupChannels } from './startup-read'
import { createMoveChain, type MoveChainApi } from './move-chain'
import { createMessageDelete, type MessageDeleteApi } from './message-delete'
import { createMessageEdit, type MessageEditApi } from './message-edit'
import { connectNotifications, type SessionNotifications } from './notification-session'
import { createMessageLink } from './message-link'
import { createReactions, type ReactionWriteApi } from './reactions'
import { createReactorList, type ReactorListApi } from './reactor-list'
import { repliesApi, type RepliesApi } from './replies'
import { createReplyCounts, type ReplyCountsApi } from './reply-counts'
import { createReplySync } from './reply-sync'
import { createSavedMessages, savedMessagesApi, type SavedMessagesApi } from './saved-messages'
import { createSections, sectionsApi, type SectionsApi } from './sections'
import { timelineApi, type SyncOptions } from './sync'
import { createTopicSync } from './topic-sync'
import { topicsApi, type TopicsApi } from './topics'
import { unreadApi, type UnreadApi } from './unread'
import { createUnreadSync } from './unread-sync'

export async function startInitialChannels(organizationId: string, accountSignal: AbortSignal, fallback = false) {
  const request = new AbortController()
  const signal = AbortSignal.any([accountSignal, request.signal])
  // Match the Channel list deadline while there is no session controller.
  const timeout = setTimeout(() => request.abort(), 10_000)
  try {
    return await api.listChannels(organizationId, undefined, signal, undefined,
      markChannelsRead(fallback ? ['initial', 'startup-fallback'] : ['initial']))
  } finally {
    clearTimeout(timeout)
  }
}

export function createSessionEndReporter(onEnded: () => void, accountSignal?: AbortSignal) {
  let ended = false
  return () => {
    if (ended || accountSignal?.aborted) return false
    ended = true
    onEnded()
    return true
  }
}

export type SessionOptions = {
  selfId: string
  organizationId?: string
  /** Account-lifetime owner fences this callback, including late 401s after an Organization switch. */
  onEnded: () => void
  /** Aborted by the Account owner after it fences the ended Account Session. */
  accountSignal?: AbortSignal
  channelsApi?: ChannelsApi
  /** The first ordinary Channel list may already be in flight when the core starts. */
  initialChannels?: StartupChannels
  initialTimeline?: InitialTimeline
  initialChannelHint?(): string | null
  staged?: ReturnType<ReturnType<typeof startInitialSelection>['stage']>['staged']
  connectGate?: Promise<void>
  onTimelineAuthors?(identities: api.DisplayIdentity[]): void
  topicsApi?: TopicsApi
  replyCountsApi?: ReplyCountsApi
  repliesApi?: RepliesApi
  moveChainApi?: MoveChainApi
  reactionsApi?: ReactionWriteApi
  reactorListApi?: ReactorListApi
  reactionWritesEnabled?: boolean
  editMessageApi?: MessageEditApi
  deleteMessageApi?: MessageDeleteApi
  messageWritesEnabled?: boolean
  unreadApi?: UnreadApi
  dmsApi?: DmsApi
  sectionsApi?: SectionsApi
  savedMessagesApi?: SavedMessagesApi
  initialRole?: api.Role
  initialCanCreateChannels?: boolean
  onIdentity?: (identity: api.Identity) => void
  onIdentityInvalidated?: () => void
  notifications?: SessionNotifications
  sync?: Partial<SyncOptions>
}

/** One Organization's controllers. Closing fences its data, while late 401s still reach the Account owner. */
export function createSession(options: SessionOptions) {
  const organizationId = options.organizationId ?? ''
  let closed = false
  let notifications: ReturnType<typeof connectNotifications> | undefined
  let closeSections: (() => void) | undefined
  const notifyEnded = createSessionEndReporter(() => {
    options.notifications?.account.reset()
    closeSections?.()
    channelCreation.close()
    activity.close()
    options.onEnded()
  }, options.accountSignal)
  let unavailable = false
  let dms: Dms | undefined
  let history: ReturnType<typeof createTopicSync>['sync'] | undefined
  const accessLifetime = () => options.accountSignal?.aborted ? 'replaced_session' : closed || unavailable ? 'retired_organization' : 'current'
  const reportAccess: NonNullable<SyncOptions['reportSyncAccess']> = (result, source?) => {
    if (result.ok) return
    const outcome = accessOutcome('organization', accessLifetime(), api.normalizedFailure(result))
    if (outcome === 'account_ended') {
      if (notifyEnded() && !closed) void source?.close()
    } else if (outcome === 'organization_unavailable') terminate()
  }
  const observeResponse = async <T>(run: () => Promise<api.Result<T>>, report?: typeof reportAccess): Promise<api.Result<T>> => {
    const issue = history?.historyIssue()
    const result = await run()
    report?.(result)
    const decision = history?.observeHistoryResult(api.historyObservation(result), issue, accessLifetime())
    if (decision === 'stale' || decision === 'reset') return { ok: false, kind: 'network' }
    // Retired controllers fence their own completions, so preserve the original HTTP outcome.
    return result
  }
  const observe = <T>(run: () => Promise<api.Result<T>>) => observeResponse(run, reportAccess)
  // These controllers report access through sync.reportAccess.
  const observeHistory = <T>(run: () => Promise<api.Result<T>>) => observeResponse(run)
  const channelAccess = createChannelAccess()
  const channelRevokeListeners = new Set<(channelId: string) => void>()
  function revokeChannel(id: string) {
    options.staged?.retireGrant?.(id)
    channelAccess.revoke(id)
    options.initialTimeline?.discard(id)
    sections.hideChannel(id); dms?.access(id, true); channels.revoke(id); unread.activityRevoke(id)
    savedMessages.onChannelRevoked(id)
    for (const listener of [...channelRevokeListeners]) listener(id)
    const channel = sync.get().channels[id]
    if (channel?.watched && !channel.subscription && channel.cursor === null && channel.state !== 'unavailable') {
      void sync.channelUnavailable(id)
    }
  }
  const activity = createActivity({
    kind: id => isDm(id) ? 'dm' : channels.isOrdinary(id) ? 'channel' : undefined,
    watched: id => sync.get().channels[id]?.subscription?.confirmed === true,
    connectionEpoch: () => sync.get().connection,
    lifetime: accessLifetime,
    watermark: id => unread.activityWatermark(id),
    mainReadSeq: id => unread.activityMainCoverage(id),
    topicReadSeq: (id, topic) => unread.activityTopicCoverage(id, topic),
    // Subscribe rechecks Channel access (C9) and Organization Membership (C10) after the startup snapshot.
    ready: () => {
      if (options.staged && !activityReady) markPerformance(STARTUP_MARKS.socketReady)
      activityReady = true
      dms?.ready()
      sections.ready()
      if (savedMessages.isActivated()) savedMessages.ready()
    },
    read: notice => {
      if (notice.topic_id !== null) topics.activityTopicRead(notice.channel_id, notice.topic_id, notice.read_seq)
      unread.activityRead(notice.channel_id, notice.topic_id, notice.read_seq, true)
    },
    revoke: revokeChannel,
    access: id => {
      options.staged?.retireGrant?.(id)
      notifications?.fence(id)
      channelAccess.grant(id)
      options.initialTimeline?.discard(id)
      dms?.access(id); unread.activityAccess(id); topics.activityAccess(id); channels.refreshOpen()
      if (savedMessages.isActivated()) savedMessages.onChannelListChanged([id])
    },
    reconcile: () => {
      unread.activityReconcile()
    },
    reset: () => {
      if (savedMessages.isActivated()) savedMessages.resetHistory()
    },
    random: options.sync?.random,
  })
  const isDm = (id: string) => dms?.get().rows.some(row => row.identity.id === id) ?? false
  let isKnownOrdinary = (_id: string) => false
  const source: ChannelsApi = options.channelsApi ?? {
    listChannels: (signal, readId) => api.listChannels(organizationId, undefined, signal, { history_generation: history?.get().historyGeneration }, readId),
    createChannel: body => api.createChannel(organizationId, body),
    listArchivedChannels: (signal, readId) => api.listChannels(organizationId, undefined, signal, { archived: true, history_generation: history?.get().historyGeneration }, readId),
    getChannel: (id, signal) => api.getChannel(organizationId, id, undefined, signal),
    updateChannel: (id, body) => api.updateChannel(organizationId, id, body),
  }
  const timeline = options.sync?.api ?? timelineApi(organizationId)
  const topicSource = options.topicsApi ?? topicsApi(organizationId, () => history?.get().historyGeneration)
  const replySource = options.repliesApi ?? repliesApi(organizationId)
  const unreadSource = options.unreadApi ?? unreadApi(organizationId, () => history?.get().historyGeneration)
  const topicComposition = createTopicSync({ ...options.sync, activity, channelAccess, selfId: options.selfId, organizationId,
    accountSignal: options.accountSignal,
    connectGate: options.connectGate ?? options.sync?.connectGate,
    isDm, isKnownOrdinary: id => isKnownOrdinary(id), initialTimeline: options.initialTimeline,
    onTimelineAuthors: options.onTimelineAuthors,
    startupBootstrap: options.staged?.ordinaryBootstrap,
    onInitialReadPosition: (channel, readSeq, asOfSeq) => unread.seedMainEntry(channel, readSeq, asOfSeq),
    api: { listChannelEvents: (channel, query) => observe(() => timeline.listChannelEvents(channel, query)),
      listMessages: (channel, query) => observe(() => timeline.listMessages(channel, query)),
      sendMessage: (channel, body) => timeline.sendMessage(channel, body) },
    onSendResponse: (channel, result) => {
      if (!closed && !unavailable) dms?.peerRefusal(channel, result)
    },
    topicsApi: {
      listTimeline: (channel, query, signal, request) => observeHistory(() => request
        ? topicSource.listTimeline(channel, query, signal, request) : topicSource.listTimeline(channel, query)),
      listTopics: (channel, query, signal) => observeHistory(() => signal ? topicSource.listTopics(channel, query, signal) : topicSource.listTopics(channel, query)),
      getTopicSummary: (channel, topic, signal) => observeHistory(() => signal ? topicSource.getTopicSummary(channel, topic, signal) : topicSource.getTopicSummary(channel, topic)),
      listTopicMessages: (channel, topic, query) => observeHistory(() => topicSource.listTopicMessages(channel, topic, query)),
    },
    checkMembership: options.sync?.checkMembership ?? (() => observe(() => api.getOrganizationMe(organizationId))),
    onSessionEnded: notifyEnded,
    onAmbiguousChannelLoss: id => notifications?.fence(id),
    reportOrganizationUnavailable,
    reportSyncAccess: reportAccess,
  })
  history = topicComposition.sync
  const replyComposition = createReplySync(
    {
      ...options.sync,
      channelAccess,
      selfId: options.selfId,
      organizationId,
      repliesApi: {
        listReplyChain: (channel, anchor, query) => observeHistory(() => options.accountSignal
          ? replySource.listReplyChain(channel, anchor, query, options.accountSignal)
          : replySource.listReplyChain(channel, anchor, query)),
      },
    },
    topicComposition.sync,
  )
  const { topics } = topicComposition
  const { replies } = replyComposition
  const { sync, unread } = createUnreadSync(
    {
      ...options.sync,
      channelAccess,
      selfId: options.selfId,
      organizationId,
      refreshList: !options.channelsApi ? async () => { await Promise.resolve().then(() => channels.load()) } : undefined,
      ensureList: !options.channelsApi ? async () => { await channels.ensure() } : undefined,
      refreshArchived: () => channels.refreshArchived(),
      refreshDms: () => dms?.refresh(),
      isDm,
      readTopicSummary: options.unreadApi ? undefined : topics.readTopicSummary,
      unreadApi: {
        listChannels: (signal, readId) => observeHistory(() => unreadSource.listChannels(signal, readId)),
        markRead: (scope, body) => observeHistory(() => unreadSource.markRead(scope, body)),
        getTopicSummary: (channel, topic) => observeHistory(() => unreadSource.getTopicSummary(channel, topic)),
      },
    },
    { sync: replyComposition.sync, topics },
  )
  const applyUnavailable = sync.unavailable
  sync.unavailable = async () => reportOrganizationUnavailable()
  const replyCounts = createReplyCounts(sync, { replies, topics }, {
    api: (channel, body, signal) => observeHistory(() => options.replyCountsApi ? options.replyCountsApi(channel, body, signal) : api.getReplyCounts(organizationId, channel, body, signal)),
    requestTimeoutMs: options.sync?.requestTimeoutMs, random: options.sync?.random, channelAccess,
  })
  const moveChain = createMoveChain(sync, replies, {
    newId: options.sync?.newId, requestTimeoutMs: options.sync?.requestTimeoutMs,
    async api(channel, anchor, body) {
      const result = await (options.moveChainApi?.(channel, anchor, body) ?? api.moveChain(organizationId, channel, anchor, body))
      reportAccess(result)
      return result
    },
  })
  const resolveMessage = (channelId: string, messageId: string) => {
    const t = topics.get(channelId)
    for (const line of t.lines) {
      if (line.kind === 'message' && line.message.id === messageId) return line.message
    }
    for (const topic of t.topics) {
      const found = t.topic(topic.topicId).messages.find(m => m.id === messageId)
      if (found) return found
    }
    const r = replies.get(channelId)
    const inReply = r.messages.find(m => m.id === messageId)
    if (inReply) return inReply
    if (r.anchor?.id === messageId) return r.anchor
    return undefined
  }
  const reactions = createReactions(sync, {
    selfId: () => options.selfId,
    writesEnabled: options.reactionWritesEnabled,
    newId: options.sync?.newId,
    accessLifetime,
    onAccess: reportAccess,
    resolveMessage,
    api: (channel, messageId, body) =>
      options.reactionsApi?.(channel, messageId, body) ?? api.setReaction(organizationId, channel, messageId, body),
  })
  const reactorList = createReactorList({
    onAccess: reportAccess,
    api: (channel, messageId, emoji, cursor, signal) =>
      options.reactorListApi?.(channel, messageId, emoji, cursor, signal) ??
      api.listReactionMembers(organizationId, channel, messageId, emoji, cursor, undefined, signal),
  })
  const navigationTargets = createNavigationTargets({
    topic: (channel, topic) => observe(() => topicSource.getTopicSummary(channel, topic)),
    reply: (channel, message) => observe(() => replySource.listReplyChain(channel, message, { limit: 1 })),
    channelUnavailable: channel => { void sync.channelUnavailable(channel) },
  }, channelAccess, sync)
  const messageLink = createMessageLink({
    listMessages: (channel, query, signal) => observe(() => timeline.listMessages(channel, query, signal)),
    channelUnavailable: channel => { void sync.channelUnavailable(channel) },
  }, channelAccess, sync)
  const searchAnchor = createSearchAnchor(sync, {
    timeline: ({ channelId }, query, signal) => observe(() => topicSource.listTimeline(channelId, query, signal)),
    messages: ({ channelId, topicId }, query, signal) => observe(() => topicId
      ? topicSource.listTopicMessages(channelId, topicId, query, signal)
      : timeline.listMessages(channelId, query, signal)),
    reply: ({ channelId, messageId }, query, signal) => {
      const account = options.accountSignal
      const combined = account && signal ? AbortSignal.any([account, signal]) : account ?? signal
      return observe(() => replySource.listReplyChain(channelId, messageId, query, combined))
    },
  }, channelAccess)
  const stopSearchBudget = searchAnchor.subscribe(() => {
    const view = searchAnchor.get()
    const target = view?.status === 'missing' || view?.target.replyRootId ? undefined : view?.target
    topics.reserveSearch(target?.channelId, target?.topicId ? 'topic' : 'main', target ? SEARCH_WINDOW_LIMIT : 0)
  })
  let watched: string | null = null
  const { listArchivedChannels, getChannel, updateChannel } = source
  let initialChannels = options.initialChannels
  let activityReady = false
  let listSuperseded = false
  function readChannels(signal?: AbortSignal, readId?: string) {
    const load = () => observe(() => options.channelsApi ? source.listChannels(signal, readId) : unreadSource.listChannels(signal, readId))
    return notifications?.list(load, data => data.channels) ?? load()
  }
  function loadInitial(signal: AbortSignal) {
    const initial = initialChannels
    initialChannels = undefined
    return initial?.then(async result => {
      if (result === supersededRead) {
        listSuperseded = true
        return result
      }
      if (result.ok) {
        if (signal.aborted) return { ok: false, kind: 'network' } as const
        const history = sync.observeHistoryResult({ kind: 'prefetched', ...api.readHistoryGeneration(result.data) }, undefined, accessLifetime())
        if (history === 'stale' || options.staged?.historyConflict) return readChannels(signal, markChannelsRead(['reconcile']))
      }
      return observe(() => Promise.resolve(result))
    })
  }
  const hasUnread = (row: api.Channel): row is api.UnreadChannel => 'as_of_seq' in row && completeCountFields(row)
  const restoreUnwatchedAccess = (id: string) => {
    if (channelAccess.isRevoked(id) && sync.get().channels[id]?.watched !== true) channelAccess.grant(id)
  }
  const channels = createChannels(
    {
      listChannels: readChannels,
      createChannel: body => observe(() => source.createChannel(body)),
      listArchivedChannels: listArchivedChannels && ((signal, readId) => {
        const load = () => observe(() => listArchivedChannels(signal, readId))
        return notifications?.list(load, data => data.channels) ?? load()
      }),
      getChannel: getChannel && ((id, signal) => observe(() => getChannel(id, signal))),
      updateChannel: updateChannel && (async (id, body) => {
        const result = await updateChannel(id, body)
        reportAccess(result)
        return result
      }),
    },
    id => {
      if (!closed && !unavailable && id === watched && sync.get().organization === 'available') {
        if (sync.get().channels[id]?.state === 'unavailable') {
          void sync.watch(id)
        } else if (unread.get(id).stopped || unread.get(id).main.stopped) {
          void unread.enter({ channel: id, topicId: null })
        }
      }
    },
    activity,
    rows => {
      for (const row of rows) restoreUnwatchedAccess(row.id)
      const baselines = rows.filter(hasUnread)
      if (baselines.length || rows.length === 0) unread.activitySnapshot(baselines)
    },
    {
      initialHint: options.initialChannelHint,
      staged: options.staged,
      loadInitial,
      waitForReady: () => listSuperseded && !activityReady,
      onStartupAccessLost: id => {
        options.initialTimeline?.discard(id)
        channelAccess.revoke(id)
        void sync.channelUnavailable(id)
      },
      canOpen: (id, existingOpen) => !isDm(id) && sync.get().channels[id]?.state !== 'unavailable' && (existingOpen || !channelAccess.isBlocked(id)),
      verifyOrdinary: (id, signal) => observe(() => topicSource.listTopics(id, { limit: 1 }, signal)),
      unavailable: id => { void sync.channelUnavailable(id) },
      onOpen: channel => unread.activityArchive(channel.id, channel.archived),
      onArchivedSnapshot: rows => {
        for (const row of rows) restoreUnwatchedAccess(row.id)
        const active = new Set(channels.get().channels.map(c => c.id))
        unread.activityArchivedSnapshot(rows.filter(row => !active.has(row.id)))
      },
      connectionEpoch: () => {
        if (initialChannels !== undefined) return null
        const state = sync.get()
        return state.connected && state.connection !== null ? state.connection : null
      },
      coversUnread: rows => rows.every(row => !hasUnread(row) || unread.activityCoversListBaseline(row)),
      onListSnapshot: (rows, data, archived) => notifications?.ordinaryList(rows, data, archived),
    },
  )
  const fetchCurrentMessage = async (
    channelId: string,
    messageId: string,
    createdSeq: number,
    historyGeneration?: string,
    isCurrent?: () => boolean,
  ): Promise<api.Result<api.Message>> => {
    const accessGen = channelAccess.generation(channelId)
    const startHistoryEpoch = sync.get().historyEpoch
    if (channelAccess.isRevoked(channelId) || (isCurrent && !isCurrent())) {
      return { ok: false, kind: 'network' }
    }
    const result = await observe(() =>
      timeline.listMessages(channelId, {
        after_seq: Math.max(0, createdSeq - 1),
        limit: 1,
        ...(historyGeneration ? { history_generation: historyGeneration } : {}),
      }),
    )
    if (
      !channelAccess.isCurrent(channelId, accessGen) ||
      sync.get().historyEpoch !== startHistoryEpoch ||
      (isCurrent && !isCurrent())
    ) {
      return { ok: false, kind: 'network' }
    }
    if (!result.ok) return result
    const found = result.data.messages.find(m => m.id === messageId)
    if (!found) return { ok: false, kind: 'network' }
    await sync.settleHistory(channelId, [found])
    return { ok: true, data: found }
  }
  const subscribeChannelsAndAccess = (listener: () => void) => {
    const stopChannels = channels.subscribe(listener)
    const stopAccess = channelAccess.subscribe(listener)
    return () => { stopChannels(); stopAccess() }
  }
  const messageEdit = createMessageEdit(sync, {
    writesEnabled: options.messageWritesEnabled,
    requestTimeoutMs: options.sync?.requestTimeoutMs,
    newId: options.sync?.newId,
    accessLifetime,
    isChannelArchived: id => channels.isArchived(id),
    isChannelArchivePending: id => channels.isArchiveStatePending(id),
    isChannelRevoked: id => channelAccess.isRevoked(id),
    subscribeChannels: subscribeChannelsAndAccess,
    onAccess: reportAccess,
    resolveMessage,
    fetchMessage: fetchCurrentMessage,
    api: (channel, messageId, body) =>
      options.editMessageApi?.(channel, messageId, body) ?? api.editMessage(organizationId, channel, messageId, body),
  })
  const messageDelete = createMessageDelete(sync, {
    writesEnabled: options.messageWritesEnabled,
    requestTimeoutMs: options.sync?.requestTimeoutMs,
    newId: options.sync?.newId,
    accessLifetime,
    isChannelArchived: id => channels.isArchived(id),
    isChannelArchivePending: id => channels.isArchiveStatePending(id),
    isChannelRevoked: id => channelAccess.isRevoked(id),
    subscribeChannels: subscribeChannelsAndAccess,
    onAccess: reportAccess,
    resolveMessage,
    fetchMessage: fetchCurrentMessage,
    api: (channel, messageId, body) =>
      options.deleteMessageApi?.(channel, messageId, body) ?? api.deleteMessage(organizationId, channel, messageId, body),
  })
  let listAccess: MemberListAccess = options.initialRole ?? 'guest'
  let roleFreshVersion = 0
  let listFreshVersion = 0
  const leftAccess = new Map<string, { role: number; list: number }>()
  const prevWatched = new Set<string>()
  const isVerifiedNonGuest = () => listAccess === 'owner' || listAccess === 'admin' || listAccess === 'member'
  const hasFreshAccess = (id: string) => {
    const left = leftAccess.get(id)
    return left !== undefined && roleFreshVersion > left.role && listFreshVersion > left.list
  }
  const knownPublicChannel = (id: string) => {
    const auth = channels.authorizedList.get()
    if (!auth.current) return false
    const listed = auth.channels.find(c => c.id === id)
    if (listed) return listed.visibility === 'public'
    const state = channels.get()
    const archived = state.archivedList?.status === 'ready'
      ? state.archivedList.channels.find(c => c.id === id)
      : undefined
    if (archived) return archived.visibility === 'public'
    return state.openChannel?.id === id && !state.openChannelPending && state.openChannel.visibility === 'public'
  }
  isKnownOrdinary = id => !closed && !unavailable && isVerifiedNonGuest() && hasFreshAccess(id) && channels.isOrdinary(id) && !isDm(id) && knownPublicChannel(id)
  const savedContextApi = {
    ...(source.getChannel
      ? { getChannel: (id: string, signal?: AbortSignal) => observe(() => source.getChannel!(id, signal ?? new AbortController().signal)) }
      : {}),
    getTopicSummary: (channelId: string, topicId: string, signal?: AbortSignal) =>
      observeHistory(() => signal ? topicSource.getTopicSummary(channelId, topicId, signal) : topicSource.getTopicSummary(channelId, topicId)),
  }
  const savedMessages = createSavedMessages({
    organizationId,
    api: options.savedMessagesApi
      ? { ...savedContextApi, ...options.savedMessagesApi }
      : { ...savedMessagesApi(organizationId), ...savedContextApi },
    onAccess: reportAccess,
  })
  let lastAuthorizedChannelKey: string | null = null
  let lastAuthorizedChannels: Map<string, { name: string; archived: boolean }> | null = null
  const stopAuthorizedList = channels.authorizedList.subscribe(() => {
    const auth = channels.authorizedList.get()
    if (auth.current) {
      listFreshVersion++
      const key = JSON.stringify(auth.channels.map(c => [c.id, c.name, c.visibility, c.archived]))
      if (key !== lastAuthorizedChannelKey) {
        const prev = lastAuthorizedChannels
        const next = new Map(auth.channels.map(c => [c.id, { name: c.name, archived: c.archived }]))
        lastAuthorizedChannelKey = key
        lastAuthorizedChannels = next
        if (prev !== null && savedMessages.isActivated()) {
          const changedIds: string[] = []
          for (const [id, entry] of prev) {
            const current = next.get(id)
            if (!current || current.name !== entry.name || current.archived !== entry.archived) {
              changedIds.push(id)
            }
          }
          savedMessages.onChannelListChanged(changedIds)
        }
      }
    }
    topics.refreshPending()
  })
  const channelCreation = createChannelCreation(options.initialCanCreateChannels ?? false, channels.create)
  const sections = createSections({
    api: options.sectionsApi ?? sectionsApi(organizationId), activity, list: channels.authorizedList, observeAccess: reportAccess,
    onChannelDenied: id => notifications?.fence(id),
    random: options.sync?.random, timeoutMs: options.sync?.requestTimeoutMs,
  })
  closeSections = sections.close
  const dmSource = options.dmsApi ?? dmsApi(organizationId)
  dms = createDms({ api: {
    list: (query, signal) => {
      const load = () => observe(() => dmSource.list({ history_generation: history?.get().historyGeneration, ...query }, signal))
      return notifications?.list(load, data => data.dms) ?? load()
    },
    changes: (query, signal) => observe(() => dmSource.changes(query, signal)),
    open: (body, signal) => observe(() => dmSource.open(body, signal)),
  }, activity, watched: id => sync.get().channels[id]?.subscription?.confirmed === true,
  waitForReady: true,
  baseline: (dm, replace) => {
    restoreUnwatchedAccess(dm.id); unread.activityDmSnapshot(dm, replace); notifications?.dmBaseline(dm)
  },
  processed: identity => {
    if (channels.get().selectedId === identity.id) channels.refreshOpen()
    topicComposition.resolveDm(identity.id)
  },
  drop: id => unread.activityRevoke(id),
  select: id => {
    if (closed || unavailable) return
    const same = channels.get().selectedId === id
    channels.selectHint(id)
    if (same && sync.get().channels[id]?.state === 'unavailable') void sync.watch(id)
  }, random: options.sync?.random, timeoutMs: options.sync?.requestTimeoutMs })
  if (options.notifications) {
    notifications = connectNotifications({
      ...options.notifications, organizationId, selfId: options.selfId, sync, unread, timeline, reportAccess,
      timeoutMs: options.sync?.requestTimeoutMs, random: options.sync?.random,
      refreshLists: () => {
        channels.authorizedList.invalidate()
        channels.refreshArchived()
        dms?.refresh()
      },
      channelDenied: id => {
        const channel = sync.get().channels[id]
        revokeChannel(id)
        if (channel?.watched) void sync.channelUnavailable(id)
        activity.invalidate('channels', 'access')
        activity.invalidate('dms', 'access')
        activity.invalidate('sections', 'access')
        channels.refreshArchived()
      },
    })
  }
  const stopNotificationDms = options.notifications && dms.subscribe(() => {
    if (options.notifications?.account.enabled()) notifications?.retainDms(new Set(dms?.get().rows.map(row => row.identity.id)))
  })
  const stopActivity = sync.onActivity(activity.notice)
  function retireOrganization() {
    if (closed || unavailable) return false
    unavailable = true
    notifications?.close()
    channelCreation.close()
    activity.close(); capabilities.close()
    reactions.close(); reactorList.close()
    savedMessages.markUnavailable()
    channels.close()
    sections.close()
    dms?.close()
    return true
  }
  function terminate() {
    if (retireOrganization()) return applyUnavailable()
  }
  // Socket and selection reports enter through sync before the Organization controllers retire.
  function reportOrganizationUnavailable(apply = applyUnavailable) {
    if (!closed && !unavailable && sync.get().organization === 'available') return apply()
  }
  const memberListAccess = () => listAccess
  const capabilities = createActivityTarget({
    load: signal => observe(() => api.getOrganizationMe(organizationId, undefined, signal)),
    accept: identity => {
      listAccess = identity.member.role
      roleFreshVersion++
      topics.refreshPending()
      // Resume held lists after revalidation. A confirmed Guest starts with no rows.
      activity.invalidateMemberLists()
      options.onIdentity?.(identity)
      channelCreation.confirm(identity.organization.capabilities.can_create_channels.allowed)
    },
    hide: reason => {
      if (listAccess !== null) listAccess = listAccess === 'guest' ? null : 'revalidating'
      topics.refreshPending()
      options.onIdentityInvalidated?.()
      channelCreation.invalidate(reason)
    },
    error: () => {
      options.onIdentityInvalidated?.()
      channelCreation.failed()
      if (listAccess === null) return
      listAccess = null
      topics.refreshPending()
      activity.invalidateMemberLists()
    },
    terminal: r => !r.ok && accessOutcome('capabilities', 'current', api.normalizedFailure(r)) !== 'local_outcome',
  })
  activity.hold('capabilities', capabilities)
  let historyEpoch = sync.get().historyEpoch
  let connection = sync.get().connection, connected = sync.get().connected
  let openUnavailable = false
  const stopSync = sync.subscribe((_changedChannels, records) => {
    const state = sync.get()
    if ((connection !== null && connection !== state.connection) || (connected && !state.connected)) sections.disconnected()
    connection = state.connection; connected = state.connected
    if (historyEpoch !== state.historyEpoch) {
      historyEpoch = state.historyEpoch
      dms?.resetHistory()
      navigationTargets.resetHistory()
      messageLink.resetHistory()
      channels.resetHistory()
      reactions.resetHistory()
      reactorList.close()
      if (savedMessages.isActivated()) savedMessages.resetHistory()
    }
    if (records) {
      for (const list of records.values()) {
        for (const m of list) {
          if (m.deleted) savedMessages.onMessageDeleted(m.id)
        }
      }
    }
    if (!state.connected) activity.disconnected()
    if (state.organization === 'unavailable') { retireOrganization(); return }
    const openReactors = reactorList.get()
    if (openReactors.open && openReactors.channelId && openReactors.messageId) {
      const ch = state.channels[openReactors.channelId]
      const unavailableChannel = ch?.state === 'unavailable' || channelAccess.isRevoked(openReactors.channelId)
      const tombstoned =
        ch?.messages.some(m => m.id === openReactors.messageId && m.deleted) === true ||
        records?.get(openReactors.channelId)?.some(m => m.id === openReactors.messageId && m.deleted) === true
      if (unavailableChannel || tombstoned) reactorList.close()
    }
    for (const [id, ch] of Object.entries(state.channels)) {
      if (ch.watched) {
        prevWatched.add(id)
        if (ch.subscription?.confirmed) leftAccess.delete(id)
      } else if (prevWatched.delete(id)) {
        leftAccess.set(id, { role: roleFreshVersion, list: listFreshVersion })
      }
    }
    for (const id of [...prevWatched]) {
      if (!state.channels[id]?.watched) {
        prevWatched.delete(id)
        leftAccess.set(id, { role: roleFreshVersion, list: listFreshVersion })
      }
    }
    const id = channels.get().selectedId
    const nextUnavailable = id !== null && state.channels[id]?.state === 'unavailable'
    if (nextUnavailable !== openUnavailable) {
      openUnavailable = nextUnavailable
      channels.refreshOpen()
    }
  })
  type MemberEntry = { controller: ReturnType<typeof createChannelMembers>; lost: boolean; release?: () => void }
  const memberControllers = new Map<string, MemberEntry>()
  function holdMembers(id: string, entry: MemberEntry) {
    entry.release?.()
    entry.release = activity.hold(`channel-members:${id}`, entry.controller.activityTarget)
  }
  function releaseMembers(id: string, controller: ReturnType<typeof createChannelMembers>) {
    const entry = memberControllers.get(id)
    if (entry?.controller !== controller) return
    memberControllers.delete(id)
    entry.release?.()
    entry.release = undefined
  }
  function reconcileMemberEntry(id: string, entry: MemberEntry) {
    if (memberControllers.get(id) !== entry) return
    const lost = sync.get().organization === 'unavailable' || sync.get().channels[id]?.state === 'unavailable' || channelAccess.isRevoked(id)
    const wasLost = entry.lost
    entry.lost = lost
    if (lost) {
      entry.release?.()
      entry.release = undefined
      entry.controller.unavailable()
    } else if (wasLost) {
      holdMembers(id, entry)
      entry.controller.reselect()
    }
  }
  const stopMemberAccess = sync.subscribe(() => {
    for (const [id, entry] of [...memberControllers]) reconcileMemberEntry(id, entry)
  })
  const stopMemberChannelAccess = channelAccess.subscribe(change => {
    const entry = memberControllers.get(change.channelId)
    if (entry) reconcileMemberEntry(change.channelId, entry)
    if (change.kind === 'revoke') {
      const openReactors = reactorList.get()
      if (openReactors.open && openReactors.channelId === change.channelId) reactorList.close()
    }
  })
  function followSelection() {
    const id = channels.get().selectedId
    if (id === watched) return
    options.initialTimeline?.select(id)
    if (watched !== null) void sync.unwatch(watched)
    watched = id
    dms?.trackSelection(id)
    if (id !== null) void sync.watch(id)
  }
  const stopFollowing = channels.subscribe(followSelection)
  const searchSource = createDefaultSearchSource(organizationId, {
    onEnded: notifyEnded,
    onUnavailable: terminate,
    sync,
  })
  if (options.staged?.observeDenials) {
    const startupAccess = channelAccess.capture()
    options.staged.observeDenials(id => {
      if (accessLifetime() !== 'current' || !startupAccess.isCurrent(id)) return false
      if (options.staged?.root) channels.retireStartupChannel(id)
      else {
        options.initialTimeline?.discard(id)
        channelAccess.revoke(id)
        channels.revoke(id)
        unread.activityRevoke(id)
        void sync.channelUnavailable(id)
      }
      return true
    })
  }
  void sync.start()
  // T has already been authorized. Establish its generation before the list can
  // classify itself, even if the Timeline bootstrap is still publishing rows.
  if (options.staged?.historyGeneration) {
    sync.observeHistoryResult({ kind: 'success', generation: options.staged.historyGeneration }, sync.historyIssue(), 'current')
  }
  if (options.staged?.historyConflict) {
    sync.observeHistoryResult({ kind: 'failure', status: 409, error: 'history_generation_changed' }, sync.historyIssue(), 'current')
  }
  followSelection()
  void channels.ensure()
  sections.hold()
  notifications?.start()
  return {
    sync, topics, replies, moveChain, reactions, reactorList, messageEdit, messageDelete, savedMessages, replyCounts, unread, channels, channelCreation, sections, dms, navigationTargets, messageLink, searchAnchor, searchSource,
    memberListAccess,
    onChannelRevoked(listener: (channelId: string) => void) {
      channelRevokeListeners.add(listener)
      return () => { channelRevokeListeners.delete(listener) }
    },
    holdActivity: (key: string, target: ActivityTarget) => activity.hold(key, target),
    channelMembers(channel: string) {
      memberControllers.get(channel)?.controller.close()
      const controller = createChannelMembers(organizationId, channel, reportAccess,
        api, () => { void sync.channelUnavailable(channel) }, () => channels.load(), memberListAccess)
      const rawClose = controller.close
      const managed: ReturnType<typeof createChannelMembers> = {
        ...controller,
        close() {
          releaseMembers(channel, managed)
          rawClose()
        },
      }
      if (closed) {
        rawClose()
        return managed
      }
      const lost = sync.get().organization === 'unavailable' || sync.get().channels[channel]?.state === 'unavailable' || channelAccess.isRevoked(channel)
      const entry: MemberEntry = { controller: managed, lost }
      memberControllers.set(channel, entry)
      if (lost) managed.unavailable()
      else {
        holdMembers(channel, entry)
        void managed.load()
        void channels.load()
      }
      return managed
    },
    close() {
      closed = true
      stopNotificationDms?.(); notifications?.close()
      channelCreation.close()
      stopActivity(); activity.close(); capabilities.close()
      navigationTargets.close(); messageLink.close(); replyCounts.close()
      reactions.close(); reactorList.destroy()
      messageEdit.close(); messageDelete.close()
      savedMessages.close()
      stopSearchBudget(); searchAnchor.close()
      stopFollowing(); stopSync(); stopAuthorizedList(); stopMemberAccess(); stopMemberChannelAccess()
      for (const { controller } of [...memberControllers.values()]) controller.close()
      memberControllers.clear()
      channelRevokeListeners.clear()
      channels.close()
      sections.close()
      dms?.close()
      void sync.close()
      channelAccess.reset()
    },
  }
}
export type Session = ReturnType<typeof createSession>
