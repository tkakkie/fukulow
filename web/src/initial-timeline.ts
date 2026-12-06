import { isOrganizationUnavailable, isSessionEnded, type ChannelList, type listTimeline, type Result, type StartupTimelineRequest, type TimelinePage } from './api'
import { createRequestDeadlines } from './request-deadlines'
import { completeCountFields } from './unread-counts'

export type InitialRead<T> = { result: Promise<Result<T> | undefined>; signal: AbortSignal; readSeq?: number }

/** Owns one first-page request until the selected Channel's bootstrap claims it. */
export function startInitialTimeline({ prefetched, readSeq, channels, membershipConfirmed, ...options }: {
  organizationId: string
  channelHint: string | null
  channels?: Promise<Result<ChannelList>>
  prefetched?: Result<TimelinePage>
  readSeq?: number
  request?: StartupTimelineRequest
  membershipConfirmed?: Promise<boolean>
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

  function discard(id?: string) {
    if (id !== undefined && id !== channel) {
      discardedBeforePick?.add(id)
      return
    }
    discardedBeforePick = undefined
    candidate = undefined
    prefetched = undefined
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
    if (prefetched) {
      const page = prefetched
      prefetched = undefined
      return page
    }
    const transport = new AbortController()
    const deadline = deadlines.start(undefined, {
      signal: options.accountSignal,
      timeoutMs: 10_000,
      onTimeout() { transport.abort(); discard() },
    })
    try {
      const transportSignal = AbortSignal.any([options.accountSignal, transport.signal])
      const result = await options.load(options.organizationId, channel, { history_generation }, undefined,
        transportSignal, ...(options.request ? [options.request] : []))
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
  candidate = { result: deadlines.wait(operation, undefined, { signal }), signal, readSeq }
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
