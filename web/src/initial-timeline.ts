import { isOrganizationUnavailable, isSessionEnded, type ChannelList, type DisplayIdentity, type getStartup, type listTimeline, type Result, type StartupResponse, type TimelinePage } from './api'
import type { Navigation } from './navigation'
import type { NavigationTarget } from './navigation-url'
import { createRequestDeadlines } from './request-deadlines'
import { completeCountFields } from './unread-counts'
import { startStartupRead } from './startup-read'

export type InitialRead<T> = { result: Promise<Result<T> | undefined>; completed?: Result<T>; current?(): boolean; signal: AbortSignal; accept?(data: T): void }

/** Owns one first-page request until the selected Channel's bootstrap claims it. */
export function startInitialTimeline({ startup, channels, membershipConfirmed, ...options }: {
  organizationId: string
  channelHint: string | null
  channels?: Promise<Result<ChannelList>>
  startup?: Promise<Result<StartupResponse> | undefined>
  membershipConfirmed?: Promise<boolean>
  onAuthors?(identities: DisplayIdentity[]): void
  accountSignal: AbortSignal
  load: typeof listTimeline
  onEnded(): void
  onUnavailable(): void
}) {
  const deadlines = createRequestDeadlines()
  const invalidated = new AbortController()
  const signal = AbortSignal.any([options.accountSignal, invalidated.signal])
  let channel = options.channelHint
  let discardedBeforePick = channel === null ? new Set<string>() : undefined
  let candidate: InitialRead<TimelinePage> | undefined
  let snapshot: StartupResponse['timeline']

  function discard(id?: string) {
    if (id !== undefined && id !== channel) {
      discardedBeforePick?.add(id)
      return
    }
    discardedBeforePick = undefined
    candidate = undefined
    snapshot = undefined
    startup = undefined
    channels = undefined
    membershipConfirmed = undefined
    // Selection fences data immediately. Let the bounded transport still report a late 401.
    invalidated.abort()
  }

  async function load() {
    let history_generation: string | undefined
    if (!channel) {
      const list = await channels
      if (signal.aborted || !list?.ok || !completeCountFields(list.data)) return
      channel = list.data.channels[0]?.id ?? null
      if (channel !== null && discardedBeforePick?.has(channel)) discard(channel)
      discardedBeforePick = undefined
      history_generation = list.data.history_generation
    }
    channels = undefined
    if (!channel || signal.aborted) return
    const confirmed = membershipConfirmed ? await membershipConfirmed : true
    membershipConfirmed = undefined
    if (!confirmed || signal.aborted) return
    const result = startup && await startup
    startup = undefined
    if (signal.aborted) return
    if (result?.ok && result.data.timeline?.channel_id === channel) {
      snapshot = result.data.timeline
      return { ok: true, data: snapshot.page } as const
    }
    if (result && !result.ok) {
      if (isSessionEnded(result) || isOrganizationUnavailable(result)) return
      // The Channel list still falls back. Keep a scoped Channel denial on the same selection.
      if (result.kind === 'http' && result.status === 404 && result.error === 'channel not found') return result
    }
    const transport = new AbortController()
    const deadline = deadlines.start(undefined, {
      signal: options.accountSignal,
      timeoutMs: 10_000,
      onTimeout() { transport.abort(); discard() },
    })
    try {
      const result = await options.load(options.organizationId, channel, { history_generation }, undefined,
        AbortSignal.any([options.accountSignal, transport.signal]))
      if (options.accountSignal.aborted) return
      if (isSessionEnded(result)) options.onEnded()
      else if (isOrganizationUnavailable(result)) options.onUnavailable()
      // Retry transient failures through the normal first-page path.
      if (result.ok || (result.kind === 'http' && (result.status === 403 || result.status === 404))) return result
    } finally { deadline.clear() }
  }

  const operation = load().catch(() => undefined).then(result => {
    if (!result || signal.aborted) discard()
    return result
  })
  candidate = {
    result: deadlines.wait(operation, undefined, { signal }), signal,
    accept(page) {
      if (!signal.aborted && snapshot?.page === page) options.onAuthors?.(snapshot.authors.identities)
      snapshot = undefined
    },
  }
  return {
    signal,
    discard,
    select(id: string | null) { if (id !== channel) discard() },
    take(id: string) {
      if (id !== channel || signal.aborted) return
      const claimed = candidate
      candidate = undefined
      return claimed
    },
  }
}

export type InitialTimeline = ReturnType<typeof startInitialTimeline>

/** Owns the early read for one Organization selection. */
export function startInitialSelection(options: Omit<Parameters<typeof startInitialTimeline>[0], 'channelHint' | 'load' | 'onUnavailable' | 'channels' | 'startup'> & {
  route(): NavigationTarget | null
  navigation?: Pick<Navigation, 'subscribe'>
  load?: typeof listTimeline
  loadStartup?: typeof getStartup
  loadChannels?(id: string, signal: AbortSignal): Promise<Result<ChannelList>>
  onUnavailableBeforeSession(): void
}) {
  const initialChannelHint = () => {
    const target = options.route()
    return target?.organizationId === options.organizationId ? target.channelId : null
  }
  let hint = initialChannelHint()
  let unavailable = false
  let closed = false
  let onUnavailable: (() => void) | undefined = options.onUnavailableBeforeSession
  const closeController = new AbortController()
  const active = () => !closed && !unavailable && !options.accountSignal.aborted
  function markUnavailable() {
    if (!onUnavailable) return
    unavailable = true
    closeController.abort()
    initialTimeline?.discard()
    onUnavailable()
  }
  let rawStartup = options.loadStartup && startStartupRead(
    options.loadStartup, options.organizationId, hint, options.accountSignal, options.onEnded, markUnavailable,
  )
  const startupReady = rawStartup?.then(() => undefined)
  const membership = options.membershipConfirmed ?? Promise.resolve(true)
  const confirmed = new Promise<boolean>(resolve => {
    if (!active()) { resolve(false); return }
    const stop = () => resolve(false)
    closeController.signal.addEventListener('abort', stop, { once: true })
    options.accountSignal.addEventListener('abort', stop, { once: true })
    void membership.then(ok => {
      closeController.signal.removeEventListener('abort', stop)
      options.accountSignal.removeEventListener('abort', stop)
      resolve(ok && active())
    })
  })
  // Keep /startup data private to the in-flight read until Membership is confirmed.
  const startup = rawStartup && confirmed.then(async ok => {
    const pending = rawStartup
    rawStartup = undefined
    if (!ok || !active() || !pending) return
    const result = await pending
    return active() ? result : undefined
  })
  const loadChannels = options.loadChannels
  const fallback = loadChannels && (() => loadChannels(options.organizationId, options.accountSignal).then(list => {
    if (isSessionEnded(list)) options.onEnded()
    return list
  }))
  let initialChannels: Promise<Result<ChannelList>> | undefined = startup ? startup.then(async result => {
    if (!active()) return { ok: false, kind: 'network' } as const
    if (result?.ok) return { ok: true, data: result.data.channel_list } as const
    if (result && (isSessionEnded(result) || isOrganizationUnavailable(result))) return result
    if (!await confirmed || !active() || !fallback) return { ok: false, kind: 'network' } as const
    return fallback()
  }) : fallback ? confirmed.then(ok => ok && active()
    ? fallback()
    : { ok: false, kind: 'network' } as const) : undefined
  const initialTimeline = options.load && startInitialTimeline({
    ...options, channelHint: hint, load: options.load, channels: initialChannels, startup, membershipConfirmed: confirmed, onUnavailable: markUnavailable,
  })
  if (initialTimeline && !initialTimeline.signal.aborted) {
    const unsubscribe = options.navigation?.subscribe(() => {
      const next = initialChannelHint()
      if (next !== hint) initialTimeline.select(next)
      hint = next
    })
    if (unsubscribe) initialTimeline.signal.addEventListener('abort', unsubscribe, { once: true })
  }
  return {
    initialChannelHint,
    get initialChannels() { return initialChannels },
    initialTimeline,
    startupReady,
    get unavailable() { return unavailable },
    attachSession(markUnavailable: () => void) { onUnavailable = markUnavailable },
    close() {
      closed = true
      rawStartup = undefined
      initialChannels = undefined
      onUnavailable = undefined
      closeController.abort()
      initialTimeline?.discard()
    },
  }
}
