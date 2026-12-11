import {
  isChannelDenial,
  isOrganizationUnavailable,
  isSessionEnded,
  searchMessages,
  type SearchHit,
  type SearchPage,
  type SearchQuery,
} from './api'
import { knownMessageState } from './identity-order'
import type { createSync } from './sync'

const SEARCH_MIN_SCALARS = 2

export type SearchRequest = SearchQuery & {
  signal?: AbortSignal
}

export type SearchFailure =
  | { kind: 'too_short'; minLength?: number }
  | { kind: 'invalid_cursor' }
  | { kind: 'unavailable' }
  | { kind: 'channel_unavailable' }
  | { kind: 'organization_unavailable' }
  | { kind: 'timeout' }
  | { kind: 'error'; retryable: boolean }

export type SearchResponse =
  | { ok: true; page: SearchPage }
  | { ok: false; failure: SearchFailure }

export interface SearchSource {
  search(request: SearchRequest): Promise<SearchResponse>
  currentHit?(hit: SearchHit): SearchHit | undefined
  subscribeHits?(listener: (update: (hit: SearchHit) => SearchHit | undefined) => void): () => void
  subscribeAccess?(onChannelUnavailable: (id: string) => void, onOrganizationUnavailable: () => void): () => void
}

export type DefaultSearchSourceOptions = {
  searchApi?: typeof searchMessages
  onEnded?: () => void
  onUnavailable?: () => void
  sync?: ReturnType<typeof createSync>
}

export function createDefaultSearchSource(
  organizationId: string,
  options: DefaultSearchSourceOptions = {},
): SearchSource {
  const searchApi = options.searchApi ?? searchMessages
  const sync = options.sync
  const reconcile = (hit: SearchHit, incoming = hit.message) => {
    const state = sync?.get()
    const channel = state?.channels[incoming.channel_id]
    if (sync?.channelAccess.isBlocked(incoming.channel_id) || channel?.state === 'unavailable' ||
      (state && (!state.running || state.organization === 'unavailable')) ||
      (state?.historyGeneration && state.historyGeneration !== incoming.history_generation)) return
    const message = knownMessageState(channel, hit.message, incoming)
    if (!message || message.deleted) return
    return message === hit.message ? hit : { ...hit, message }
  }

  return {
    currentHit: reconcile,
    subscribeAccess(onChannelUnavailable, onOrganizationUnavailable) {
      if (!sync) return () => {}
      const stopAccess = sync.channelAccess.subscribe(change => {
        if (change.revoked) onChannelUnavailable(change.channelId)
      })
      const stopSync = sync.subscribe(changed => {
        const state = sync.get()
        if (state.organization === 'unavailable') {
          onOrganizationUnavailable()
          return
        }
        for (const id of changed) {
          if (state.channels[id]?.state === 'unavailable') onChannelUnavailable(id)
        }
      })
      if (sync.get().organization === 'unavailable') onOrganizationUnavailable()
      return () => { stopAccess(); stopSync() }
    },
    subscribeHits(listener) {
      let previous = sync?.get()
      return sync?.subscribe((changed, records) => {
        const next = sync.get()
        const before = previous
        previous = next
        listener(hit => {
          const { channel_id, id } = hit.message
          if (before?.historyEpoch !== next.historyEpoch) return
          if (!changed.has(channel_id)) return next.running && next.organization === 'available' ? hit : undefined
          const old = before?.channels[channel_id], channel = next.channels[channel_id]
          if (old && channel && ((old.cursor !== null && channel.cursor === null) || old.versionEpoch !== channel.versionEpoch)) return
          return reconcile(hit, records?.get(channel_id)?.find(m => m.id === id))
        })
      }) ?? (() => {})
    },
    async search(request: SearchRequest): Promise<SearchResponse> {
      if (request.signal?.aborted) {
        return { ok: false, failure: { kind: 'error', retryable: true } }
      }
      const query: SearchQuery = {
        q: request.q,
        ...(request.channel_id !== undefined ? { channel_id: request.channel_id } : {}),
        ...(request.cursor !== undefined ? { cursor: request.cursor } : {}),
      }
      const started = sync?.get()
      const access = sync?.channelAccess.capture()
      const result = await searchApi(organizationId, query, undefined, request.signal)
      if (result.ok) {
        const current = sync?.get()
        const hits = result.data.hits.flatMap(hit => {
          const { channel_id: id } = hit.message
          const prior = started?.channels[id], channel = current?.channels[id]
          if (access?.isCurrent(id) === false || started?.historyEpoch !== current?.historyEpoch ||
            (prior && channel && (prior.versionEpoch !== channel.versionEpoch || (prior.cursor !== null && channel.cursor === null)))) return []
          const visible = reconcile(hit)
          return visible ? [visible] : []
        })
        return { ok: true, page: { ...result.data, hits } }
      }
      if (result.kind === 'network') {
        if (result.error === 'search_unavailable') {
          return { ok: false, failure: { kind: 'unavailable' } }
        }
        if (result.error === 'search_timeout') {
          return { ok: false, failure: { kind: 'timeout' } }
        }
        return { ok: false, failure: { kind: 'error', retryable: true } }
      }
      if (result.status === 400 && result.error === 'search_query_too_short') {
        return { ok: false, failure: { kind: 'too_short', minLength: SEARCH_MIN_SCALARS } }
      }
      if (result.status === 400 && result.error === 'invalid_cursor') {
        return { ok: false, failure: { kind: 'invalid_cursor' } }
      }
      if (isSessionEnded(result)) {
        options.onEnded?.()
        return { ok: false, failure: { kind: 'error', retryable: false } }
      }
      if (isOrganizationUnavailable(result)) {
        options.onUnavailable?.()
        return { ok: false, failure: { kind: 'organization_unavailable' } }
      }
      if (query.channel_id !== undefined && isChannelDenial(result, { statuses: [403, 404] })) {
        return { ok: false, failure: { kind: 'channel_unavailable' } }
      }
      if (result.status === 429) {
        return { ok: false, failure: { kind: 'error', retryable: true } }
      }
      return { ok: false, failure: { kind: 'error', retryable: false } }
    },
  }
}
