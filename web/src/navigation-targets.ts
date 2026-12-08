import type { Message, Result, TopicSummaryResponse, ReplyChainPage } from './api'
import type { ChannelAccess } from './channel-access'
import type { NavigationTarget } from './navigation-url'
import { createRequestDeadlines } from './request-deadlines'
import { knownMessageState } from './identity-order'
import type { createSync } from './sync'

type TargetState = { status: 'idle' | 'loading' | 'ready' | 'unavailable' | 'error'; name: string; targetId?: string; anchor?: Message }
const idle: TargetState = { status: 'idle', name: '' }
type Reads = {
  topic(channel: string, topic: string): Promise<Result<TopicSummaryResponse>>
  reply(channel: string, message: string): Promise<Result<ReplyChainPage>>
  channelUnavailable(channel: string): void
}

/** Resolves URL hints without rendering Topic/Reply content, owned/fenced by the Organization session. */
export function createNavigationTargets(reads: Reads, channelAccess?: ChannelAccess, sync?: ReturnType<typeof createSync>) {
  let state = { topic: idle, reply: idle }
  let generation = 0
  let key = ''
  let currentTarget: NavigationTarget | undefined
  let closed = false
  const deadlines = createRequestDeadlines()
  const listeners = new Set<() => void>()
  const publish = () => listeners.forEach(listener => listener())
  const stopSync = sync?.subscribe((changed, records) => {
    const held = state.reply.anchor
    if (!held || !changed.has(held.channel_id)) return
    const channel = sync.get().channels[held.channel_id]
    const message = records?.get(held.channel_id)?.find(m => m.id === held.id) ?? held
    const anchor = channel?.state === 'unavailable' ? undefined : knownMessageState(channel, held, message)
    if (anchor === held) return
    state = { ...state, reply: { ...state.reply, anchor } }
    publish()
  })
  const stopAccess = channelAccess?.subscribe(change => {
    if (closed || currentTarget?.channelId !== change.channelId) return
    if (change.kind === 'revoke') {
      generation++
      deadlines.cancel()
      const topic = state.topic.status === 'ready' ? state.topic : idle
      state = { topic, reply: idle }
      publish()
    } else if (change.kind === 'grant') {
      if (change.wasRevoked) generation++
      key = ''
    }
  })
  function bounded<T>(read: Promise<Result<T>>): Promise<Result<T>> {
    return deadlines.wait(read, { ok: false, kind: 'network' }, { timeoutMs: 10_000 })
  }
  async function load(target: NavigationTarget, retry = false) {
    const previousTarget = currentTarget
    currentTarget = target
    const nextKey = JSON.stringify([target.channelId, target.topicId, target.panel?.startsWith('reply:') ? target.panel : null])
    if (closed || (!retry && nextKey === key)) return
    key = nextKey
    const mine = ++generation
    const channel = target.channelId
    const reply = target.panel?.startsWith('reply:') ? target.panel.slice(6) : null
    if (channel && channelAccess?.isRevoked(channel)) {
      deadlines.cancel()
      const keepTopic = state.topic.status === 'ready' &&
        previousTarget?.channelId === channel && previousTarget?.topicId === target.topicId
      state = { topic: keepTopic ? state.topic : idle, reply: idle }
      publish()
      return
    }
    const accessGen = channel && channelAccess ? channelAccess.generation(channel) : undefined
    const versionEpoch = channel ? sync?.get().channels[channel]?.versionEpoch : undefined
    state = {
      topic: channel && target.topicId ? { status: 'loading', name: '' } : idle,
      reply: channel && reply ? { status: 'loading', name: '', targetId: reply } : idle,
    }
    publish()
    if (!channel) return
    const apply = (slot: 'topic' | 'reply', result: Result<unknown>, name: string) => {
      if (closed || mine !== generation || (channelAccess && accessGen !== undefined && !channelAccess.isCurrent(channel, accessGen))) return
      const unavailable = !result.ok && result.kind === 'http' && (result.status === 403 || result.status === 404)
      // Resource-not-found affects this hint only; Channel/Organization denial keeps C9/C10 semantics.
      if (unavailable && result.error !== 'topic_not_found' && result.error !== 'reply_chain_not_found' && result.error !== 'organization_unavailable') reads.channelUnavailable(channel)
      const message =
        slot === 'reply' && result.ok
          ? ((result.data as ReplyChainPage).messages.find(m => m.id === reply) ??
              (result.data as ReplyChainPage).messages[0])
          : undefined
      const channelState = sync?.get().channels[channel]
      const anchor = message && channelState?.versionEpoch === versionEpoch && knownMessageState(channelState, undefined, message)
      state = {
        ...state,
        [slot]: {
          status: result.ok ? 'ready' : unavailable ? 'unavailable' : 'error',
          name,
          ...(slot === 'reply' && reply ? { targetId: reply } : {}),
          ...(anchor ? { anchor } : {}),
        },
      }
      publish()
    }
    await Promise.all([
      target.topicId ? bounded(reads.topic(channel, target.topicId)).then(result => apply('topic', result, result.ok ? result.data.topic.name : '')) : undefined,
      reply ? bounded(reads.reply(channel, reply)).then(result => apply('reply', result, '')) : undefined,
    ])
  }
  return {
    get: () => state,
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener) } },
    load,
    resetHistory() {
      generation++; key = ''; deadlines.cancel()
      state = { topic: idle, reply: idle }; publish()
      if (currentTarget) void load(currentTarget)
    },
    close() { closed = true; stopSync?.(); stopAccess?.(); generation++; deadlines.cancel(); listeners.clear() },
  }
}
