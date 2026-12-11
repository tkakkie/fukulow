/**
 * Thin reactive adapter for Workspace search state, search handlers, and search-route `$effect` wiring.
 * Preserves effect order and tracked reads by registering route and anchor effects at caller-chosen points.
 */
import { untrack } from 'svelte'
import type { SearchHit } from './api'
import type { SessionModel } from './auth.svelte'
import type { ChannelsState } from './channels'
import type { DmRow } from './dm-list'
import type { Navigation } from './navigation'
import type { NavigationTarget } from './navigation-url'
import type { SearchConversation, SearchTarget } from './search'
import type { SearchPresentation } from './search-anchor.svelte'
import type { SearchSource } from './search-source'
import type { workspaceLifetimesAdapter } from './workspace-adapter.svelte'
import type { createWorkspaceController } from './workspace-controller'
import { createSearchRouteSync } from './workspace-lifetimes'

export type WorkspaceSearchOptions = {
  getSession(): SessionModel
  getNavigation(): Navigation
  getNavState(): ReturnType<Navigation['get']>
  getRoute(): NavigationTarget | null
  getOrganizationId(): string
  isOrganizationUnavailable(): boolean
  getSearchSource(): SearchSource | undefined
  getConversation(): SearchConversation | null
  getChannelsState(): ChannelsState
  getDmRows(): readonly DmRow[] | undefined
  isDm(id: string): boolean
  isKnownChannel(id: string): boolean
  selectChannel(id: string, result: SearchTarget): void
  closeDrawer(): void
  onAnnounce?(message: string): void
  workspace: ReturnType<typeof createWorkspaceController>
  lifetimes: ReturnType<typeof workspaceLifetimesAdapter>
}

export function workspaceSearchAdapter(options: WorkspaceSearchOptions) {
  const searchResult = $derived(
    options.getRoute()?.organizationId === options.getOrganizationId()
      ? options.getNavState().searchResult
      : undefined,
  )
  const searchRead = $derived(options.getSession().searchAnchor?.state)
  const searchView = $derived(searchRead?.target === searchResult ? searchRead : undefined)
  const searchRoute = $derived.by(() => {
    const routeVisit = options.getNavState().searchVisit
    const target = searchResult
    if (!routeVisit || !target) return undefined
    const visit = searchView?.visit ?? routeVisit
    const isCurrent = () => {
      const read = options.getSession().searchAnchor?.state
      const liveVisit = read && read.target === target ? read.visit : routeVisit
      return (
        options.getNavigation().get().searchVisit === routeVisit &&
        liveVisit === visit &&
        !options.isOrganizationUnavailable()
      )
    }
    return {
      visit,
      isCurrent,
      exit: () => isCurrent() && options.getNavigation().leaveSearchResult(routeVisit),
    }
  })
  const presentation = $derived.by<SearchPresentation | undefined>(() => {
    const anchor = options.getSession().searchAnchor
    if (!anchor || !searchResult || searchResult.replyRootId) return undefined
    return {
      target: searchResult,
      view: searchView,
      retry: anchor.retry,
      loadOlder: anchor.loadOlder,
      loadNewer: anchor.loadNewer,
      latest: options.getNavigation().leaveSearchResult,
      route: searchRoute,
    }
  })
  const searchReply = $derived(Boolean(searchResult?.replyRootId))
  const searchLinkReply = $derived(Boolean(searchResult?.replyRootId && searchResult.source === 'link'))

  const resolvedSearchSource = $derived(options.getSearchSource() ?? options.getSession().searchSource)
  const searchModel = $derived(options.lifetimes.search({
    get session() { return options.getSession() },
    get organizationId() { return options.getOrganizationId() },
    get source() { return resolvedSearchSource },
  }))
  const searchState = $derived(searchModel?.state)
  const searchOpen = $derived(Boolean(searchState?.open && !options.isOrganizationUnavailable()))

  function resolveContext(hit: SearchHit): string {
    const channelId = hit.message.channel_id
    if (hit.channel_kind === 'dm') {
      const peer = options.getDmRows()?.find((row) => row.identity.id === channelId)?.identity.peer
      if (!peer) return 'ダイレクトメッセージ'
      return `ダイレクトメッセージ: ${peer.name}${peer.active ? '' : '（無効）'}`
    }
    const channelsState = options.getChannelsState()
    const channelName =
      channelsState.channels.find((c) => c.id === channelId)?.name ??
      channelsState.archivedList?.channels.find((c) => c.id === channelId)?.name ??
      (channelsState.openChannel?.id === channelId ? channelsState.openChannel.name : undefined)
    const base = channelName ? `# ${channelName}` : 'チャンネル'
    const topicId = hit.message.topic_id
    if (!topicId) return base
    const topicName = options.getSession().topics(channelId).state.topics
      .find((t) => t.topicId === topicId)?.baseline?.summary.name
    return topicName ? `${base} › ${topicName}` : base
  }

  function openResult(organizationId: string, target: SearchTarget): boolean {
    return options.workspace.openSearchResult(organizationId, target, {
      get currentOrganizationId() { return options.getOrganizationId() },
      organizationUnavailable: options.isOrganizationUnavailable,
      isDm: options.isDm,
      isKnownChannel: options.isKnownChannel,
      topics: id => options.getSession().topics(id).state,
      select: options.selectChannel,
    })
  }

  function submit(value: string): boolean {
    if (!searchModel || options.isOrganizationUnavailable()) return false
    void searchModel.submit(value)
    return true
  }

  function close() {
    searchModel?.close()
  }

  function mountRouteSync() {
    $effect(() => options.lifetimes.mountSearch(
      { session: options.getSession(), organizationId: options.getOrganizationId(), source: resolvedSearchSource },
      {
        onOpenResult: openResult,
        onAnnounce: message => options.onAnnounce?.(message),
        onChannelRevoked: revoke => options.getSession().onChannelRevoked?.(revoke),
      },
    ))
    const syncSearchRoute = createSearchRouteSync()
    $effect(() => {
      syncSearchRoute(options.getRoute(), () => untrack(() => searchModel?.close()))
    })
    $effect(() => {
      const model = searchModel
      const unavailable = options.isOrganizationUnavailable()
      const conversation = options.getConversation()
      untrack(() => {
        if (unavailable) model?.markOrganizationUnavailable()
        else model?.setConversation(conversation)
      })
    })
  }

  function mountAnchorSync() {
    $effect(() => {
      options.workspace.syncSearchAnchor(
        options.getSession().searchAnchor,
        searchResult,
        options.closeDrawer,
        options.getNavState().searchVisit,
      )
    })
  }

  return {
    get model() { return searchModel },
    get state() { return searchState },
    get open() { return searchOpen },
    get view() { return searchView },
    get route() { return searchRoute },
    get presentation() { return presentation },
    get reply() { return searchReply },
    get linkReply() { return searchLinkReply },
    resolveContext,
    submit,
    close,
    setInput(value: string) { searchModel?.setInput(value) },
    selectScope(scoped: boolean) { searchModel?.selectScope(scoped) },
    openSearchResult(target: SearchTarget) { searchModel?.openSearchResult(target) },
    loadMore() { void searchModel?.loadMore() },
    retry() { void searchModel?.retry() },
    mountRouteSync,
    mountAnchorSync,
  }
}
