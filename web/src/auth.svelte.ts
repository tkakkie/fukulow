import type { ActivityTarget } from './activity'
import { createSubscriber } from 'svelte/reactivity'
import { createAuthOperations } from './auth-operations'
import { watchAuthorScope } from './author-lookup-scope'
import { createAccountSecurity } from './account-security'
import { accountSecurityAdapter } from './account-security.svelte'
import { navigationTargetsAdapter } from './navigation-targets.svelte'
import { searchAnchorAdapter, type SearchAnchorAdapter } from './search-anchor.svelte'
import { createDraftStore, type DraftStore } from './drafts'
import { createDesktopNotifications } from './desktop-notifications'
import { desktopNotificationsAdapter } from './desktop-notifications.svelte'
import { parseNavigation } from './navigation-url'
import { restore, sessionEndedMessage, setupAndSignIn, signIn, signOut, type AuthState } from './auth'
import { getInitialTimeline, getStartupChannels, getOrganizationMe, isOrganizationUnavailable, isSessionEnded, listTimeline, type Identity, type Role } from './api'
import { startInitialSelection } from './startup-read'
import type { Navigation } from './navigation'
import type { createChannelMembers } from './channel-members'
import { channelsAdapter, type ChannelsAdapter } from './channels.svelte'
import { markPerformance, STARTUP_MARKS } from './channels'
import { createSession, createSessionEndReporter, startInitialChannels, type SessionOptions } from './session'
import { initCore } from '#sync-core'
import { dmsAdapter, type DmsAdapter } from './dms.svelte'
import { createMembers, watchMemberAccess, type MemberListAccess } from './members'
import { membersAdapter } from './members.svelte'
import { messageDeleteAdapter, type MessageDeleteAdapter } from './message-delete.svelte'
import { messageEditAdapter, type MessageEditAdapter } from './message-edit.svelte'
import { messageLinkAdapter, type MessageLinkAdapter } from './message-link.svelte'
import { clearMessageFormatCache } from './message-format'
import { syncAdapter, type SyncAdapter } from './sync.svelte'
import { reactionsAdapter, reactorListAdapter, type ReactionsAdapter, type ReactorListAdapter } from './reactions.svelte'
import { repliesAdapter, type RepliesAdapter } from './replies.svelte'
import { savedMessagesAdapter, type SavedMessagesAdapter } from './saved-messages.svelte'
import { sectionsAdapter, type SectionsAdapter } from './sections.svelte'
import type { MoveDestination, MoveResult } from './move-chain'
import { topicsAdapter, type TopicsAdapter } from './topics.svelte'
import { unreadAdapter, type UnreadAdapter } from './unread.svelte'
import type { SearchSource } from './search-source'

export type { AuthState } from './auth'
type InitialSelection = Pick<SessionOptions, 'initialTimeline' | 'initialChannelHint' | 'onTimelineAuthors' | 'staged' | 'connectGate' | 'notifications'>
export type SessionModel = {
  watchAuthors?(authors: Parameters<typeof watchAuthorScope>[2]): () => void
  holdActivity?(key: string, target: ActivityTarget): unknown
  dms?: DmsAdapter
  navigationTargets?: ReturnType<typeof navigationTargetsAdapter>
  messageLink?: MessageLinkAdapter
  searchAnchor?: SearchAnchorAdapter
  searchSource?: SearchSource
  channels: ChannelsAdapter
  sections?: SectionsAdapter
  sync: SyncAdapter
  topics(id: string): TopicsAdapter
  replies?(id: string): RepliesAdapter
  reactions?: ReactionsAdapter
  reactorList?: ReactorListAdapter
  messageEdit?: MessageEditAdapter
  messageDelete?: MessageDeleteAdapter
  savedMessages?: SavedMessagesAdapter
  moveChain?(channel: string, anchor: string, destination: MoveDestination): Promise<MoveResult>
  unread?(id: string): UnreadAdapter
  channelMembers?(id: string): ReturnType<typeof createChannelMembers>
  memberListAccess?(): MemberListAccess
  onMemberListRefresh?(listener: (reason: 'access' | 'refresh') => void, onDirectoryLoad?: (listener: () => void) => () => void): () => void
  onChannelRevoked?(listener: (channelId: string) => void): () => void
  close(): void
}
export type AuthDeps = {
  restore: typeof restore
  signIn: typeof signIn
  setupAndSignIn: typeof setupAndSignIn
  signOut: typeof signOut
  getOrganization: typeof getOrganizationMe
  readStartup?: typeof getStartupChannels
  readStartupTimeline?: typeof getInitialTimeline
  readInitialChannels?: typeof startInitialChannels
  readInitialTimeline?: typeof listTimeline
  /** Resolves once the sync core is ready; rejects if it never will (main.ts shows the startup error). */
  coreReady?: () => Promise<void>
  openMembers?: (organizationId: string, onEnded: () => void, onUnavailable: () => void, memberListAccess: () => MemberListAccess) => ReturnType<typeof membersAdapter>
  openSecurity?: typeof createAccountSecurity
  openSession(selfId: string, onEnded: () => void, organizationId: string, drafts?: DraftStore, onIdentity?: (identity: Identity | null) => void, initialRole?: Role, accountSignal?: AbortSignal, initialCanCreateChannels?: boolean, initialChannels?: SessionOptions['initialChannels'], initialSelection?: InitialSelection): SessionModel
}
const defaults: AuthDeps = {
  restore, signIn, setupAndSignIn, signOut, getOrganization: getOrganizationMe, coreReady: initCore,
  readStartup: getStartupChannels,
  readStartupTimeline: getInitialTimeline,
  readInitialChannels: startInitialChannels,
  readInitialTimeline: listTimeline,
  openMembers: (id, ended, unavailable, memberListAccess) => membersAdapter(createMembers(id, ended, unavailable, undefined, memberListAccess)),
  openSession(selfId, onEnded, organizationId, drafts, onIdentity, initialRole, accountSignal, initialCanCreateChannels, initialChannels, initialSelection) {
    const session = createSession({ selfId, onEnded, organizationId, initialRole, initialCanCreateChannels, initialChannels, ...initialSelection, onIdentity, accountSignal, onIdentityInvalidated: () => onIdentity?.(null), sync: { drafts } })
    const topicAdapters = new Map<string, TopicsAdapter>()
    const replyAdapters = new Map<string, RepliesAdapter>()
    const unreadAdapters = new Map<string, UnreadAdapter>()
    return {
      watchAuthors: authors => watchAuthorScope(session.channels, session.sync, authors),
      holdActivity: session.holdActivity,
      memberListAccess: session.memberListAccess,
      navigationTargets: navigationTargetsAdapter(session.navigationTargets),
      messageLink: messageLinkAdapter(session.messageLink),
      searchAnchor: searchAnchorAdapter(session.searchAnchor),
      searchSource: session.searchSource,
      onChannelRevoked: session.onChannelRevoked,
      onMemberListRefresh: (listener, onDirectoryLoad) => watchMemberAccess(session.channels, session.sync, listener, { skipConnectRefresh: true, memberListAccess: session.memberListAccess, onDirectoryLoad }),
      channels: channelsAdapter(session.channels, session.channelCreation),
      sections: sectionsAdapter(session.sections),
      dms: dmsAdapter(session.dms),
      sync: syncAdapter(session.sync),
      topics(id: string) {
        let adapter = topicAdapters.get(id)
        if (!adapter) topicAdapters.set(id, (adapter = topicsAdapter(session.topics, id)))
        return adapter
      },
      replies(id: string) {
        let adapter = replyAdapters.get(id)
        if (!adapter) replyAdapters.set(id, (adapter = repliesAdapter(session.replies, id, session.replyCounts, session.moveChain)))
        return adapter
      },
      moveChain: session.moveChain,
      reactions: reactionsAdapter(session.reactions),
      reactorList: reactorListAdapter(session.reactorList),
      messageEdit: messageEditAdapter(session.messageEdit),
      messageDelete: messageDeleteAdapter(session.messageDelete),
      savedMessages: savedMessagesAdapter(session.savedMessages),
      unread(id: string) {
        let adapter = unreadAdapters.get(id)
        if (!adapter) unreadAdapters.set(id, (adapter = unreadAdapter(session.unread, id)))
        return adapter
      },
      channelMembers: session.channelMembers,
      close: session.close,
    }
  },
}
/** Account lifetime owns the 401 fence; each Organization selection owns a separate data generation. */
export function createAuth(deps: AuthDeps = defaults, navigation?: Navigation) {
  let view = $state<AuthState>({ screen: 'loading' })
  let organization = $state<Identity | null>(null)
  let selectedOrganizationId = $state('')
  let organizationStatus = $state<'loading' | 'ready' | 'unavailable' | 'error'>('loading')
  let session: SessionModel | null = null
  let stopMemberAvailability: (() => void) | undefined
  let stopMemberRefresh: (() => void) | undefined
  let stopAuthorScope: (() => void) | undefined
  let members = $state<ReturnType<typeof membersAdapter> | null>(null)
  let security = $state<ReturnType<typeof accountSecurityAdapter> | null>(null)
  let changes = $state(0)
  const drafts = createDraftStore()
  const notificationAccount = createDesktopNotifications()
  const notifications = desktopNotificationsAdapter(notificationAccount)
  let accountGeneration = 0
  let accountRequests = new AbortController()
  let reportAccountRejection = accountRejection(accountGeneration)
  let selectionGeneration = 0
  let closeStartup: (() => void) | undefined

  function closeOrganization() {
    closeStartup?.(); closeStartup = undefined
    stopMemberAvailability?.(); stopMemberAvailability = undefined
    stopMemberRefresh?.(); stopMemberRefresh = undefined
    stopAuthorScope?.(); stopAuthorScope = undefined
    session?.close(); session = null
    members?.close(); members = null
    clearMessageFormatCache()
    organization = null
    selectionGeneration++
    changes++
  }
  function accountRejection(generation: number) {
    return createSessionEndReporter(() => {
      if (generation === accountGeneration) void show({ screen: 'signin', notice: sessionEndedMessage })
    }, accountRequests.signal)
  }
  const route = () => navigation ? navigation.get().target
    : typeof window !== 'undefined' ? parseNavigation(window.location.href) : null

  async function selectOrganization(id: string) {
    if (view.screen !== 'app') return
    operations.clearError()
    closeOrganization()
    selectedOrganizationId = id
    organizationStatus = 'loading'
    const account = accountGeneration, selection = selectionGeneration
    const reportEnded = reportAccountRejection
    let confirmMembership!: (confirmed: boolean) => void
    const membershipConfirmed = new Promise<boolean>(resolve => { confirmMembership = resolve })
    let settleRead!: () => void
    const readStopped = new Promise<undefined>(resolve => { settleRead = () => resolve(undefined) })
    let initial: ReturnType<typeof startInitialSelection> | undefined
    const stopStartup = () => {
      confirmMembership(false)
      initial?.close()
      settleRead()
      if (closeStartup === stopStartup) closeStartup = undefined
    }
    const organizationRead = deps.getOrganization(id)
    const coreReady = deps.coreReady && Promise.resolve().then(deps.coreReady).then(() => true, () => false)
    // Account Session rejection remains authoritative even when this selection closes or is replaced.
    void organizationRead.then(result => {
      if (isSessionEnded(result)) { stopStartup(); reportEnded() }
    }, () => undefined)
    initial = startInitialSelection({
      organizationId: id, route, navigation, accountSignal: accountRequests.signal,
      membershipConfirmed,
      loadStartup: deps.readStartup, loadChannels: deps.readInitialChannels,
      loadInitialTimeline: deps.readStartupTimeline, loadTimeline: deps.readInitialTimeline,
      onEnded: reportEnded,
      onUnavailableBeforeSession: () => {
        if (account === accountGeneration && selection === selectionGeneration) organizationStatus = 'unavailable'
        stopStartup()
      },
    })
    closeStartup = stopStartup
    const result = await Promise.race([organizationRead, readStopped])
    if (!result || isSessionEnded(result)) { stopStartup(); return }
    if (account !== accountGeneration || selection !== selectionGeneration) { stopStartup(); return }
    if (!result.ok) {
      stopStartup()
      if (isOrganizationUnavailable(result) || initial.unavailable) organizationStatus = 'unavailable'
      else organizationStatus = 'error'
      return
    }
    if (initial.unavailable) { stopStartup(); return }
    confirmMembership(true)
    if (coreReady) {
      const ready = await Promise.race([coreReady, readStopped])
      if (!ready) { stopStartup(); return }
    }
    if (initial.waitForTimeline) await Promise.race([initial.waitForTimeline(), readStopped])
    if (account !== accountGeneration || selection !== selectionGeneration || initial.unavailable) { stopStartup(); return }
    const { initialChannels } = initial
    if (initial.waitForTimeline) markPerformance(STARTUP_MARKS.stage1)
    const stagedSelection = initial.stage()
    organization = result.data
    const opened = deps.openSession(result.data.member.id, reportEnded, id, drafts.scope(), identity => {
      if (account !== accountGeneration || selection !== selectionGeneration) return
      if (identity) organization = identity
      else if (organization) organization = { ...organization, organization: { ...organization.organization,
        capabilities: Object.fromEntries(Object.keys(organization.organization.capabilities).map(key => [key, { allowed: false }])) as Identity['organization']['capabilities'] } }
    }, result.data.member.role, accountRequests.signal, result.data.organization.capabilities.can_create_channels.allowed, initialChannels,
    { ...stagedSelection, notifications: {
      account: notificationAccount,
      navigate: (channel, topic) => {
        if (account === accountGeneration && selection === selectionGeneration) navigation?.openNotificationScope(id, channel, topic)
      },
    }, onTimelineAuthors: identities => {
      if (account === accountGeneration && selection === selectionGeneration) members?.authors.seed(identities)
    } })
    session = opened
    if (stagedSelection.staged) markPerformance(STARTUP_MARKS.sessionOpen)
    initial.attachSession(() => { void opened.sync.markUnavailable() })
    organizationStatus = 'ready'
    members = deps.openMembers?.(id, reportEnded, () => {
      if (account !== accountGeneration || selection !== selectionGeneration) return
      void session?.sync.markUnavailable()
    }, session.memberListAccess ?? (() => organization?.member.role ?? null)) ?? null
    if (members) {
      stopAuthorScope = session.watchAuthors?.(members.authors)
      session.holdActivity?.('members', members.activityTarget)
    }
    stopMemberAvailability = session.sync.onUnavailable(() => members?.unavailable())
    if (session.sync.unavailable) members?.unavailable()
    const currentMembers = members
    stopMemberRefresh = session.onMemberListRefresh?.(reason => {
      if (reason === 'access') currentMembers?.activityTarget.invalidate('access')
      else void currentMembers?.refreshIfActive()
    }, currentMembers?.onLoad)
    changes++
  }
  async function show(next: AuthState) {
    notificationAccount.startSession(next.screen === 'app' ? next.sessionTag : undefined)
    closeOrganization()
    security?.close(); security = null
    drafts.clear()
    accountGeneration++
    // Reply reads survive Organization switches for C6. End their transport once the Account is fenced.
    accountRequests.abort()
    accountRequests = new AbortController()
    reportAccountRejection = accountRejection(accountGeneration)
    selectedOrganizationId = ''
    organizationStatus = 'loading'
    operations.clearError()
    view = next
    if (next.screen === 'app') {
      security = accountSecurityAdapter((deps.openSecurity ?? createAccountSecurity)(reportAccountRejection))
      const requested = route()?.organizationId
      const id = requested ?? next.identity.organizations[0]?.organization_id
      if (id) await selectOrganization(id)
    }
  }

  const operations = createAuthOperations(deps, {
    generation: () => accountGeneration,
    selection: () => selectionGeneration,
    loading: () => { view = { screen: 'loading' } },
    signingOut: notificationAccount.reset,
    show,
    ended: generation => { if (generation === accountGeneration) reportAccountRejection() },
    async accepted(identity) {
      if (view.screen !== 'app') return
      const organizations = view.identity.organizations.filter(o => o.organization_id !== identity.organization.organization_id)
      view = { ...view, identity: { ...view.identity, organizations: [...organizations, identity.organization] } }
      await selectOrganization(identity.organization.organization_id)
    },
  })
  const subscribe = createSubscriber(update => operations.subscribe(update))
  return {
    get view() { return view },
    get error() { subscribe(); return operations.get().error },
    get busy() { subscribe(); return operations.get().busy },
    get organization() { return organization },
    get members() { return members },
    get security() { return security },
    notifications,
    bindNotificationPage: notificationAccount.bindPage,
    get selectedOrganizationId() { return selectedOrganizationId },
    get organizationStatus() { return session?.sync.unavailable ? 'unavailable' : organizationStatus },
    get session() { void changes; return session },
    selectOrganization: (id: string) => selectOrganization(id),
    hasUnsavedChanges: () => drafts.hasDrafts() || (session?.sync.hasUnsavedChanges() ?? false),
    acceptInvitation: operations.acceptInvitation,
    signOutAndContinue: operations.signOutAndContinue,
    load: operations.load,
    submitSetup: operations.submitSetup,
    submitSignIn: operations.submitSignIn,
    signOut: operations.signOut,
  }
}
