import {
  historyObservation,
  readHistoryGeneration,
  type Message,
  type MessageMutationResponse,
  type Result,
} from './api'
import type { AccessLifetime, HistoryObservation, HistoryObservationResult, SyncView } from './protocol-types'

export const DEFAULT_MUTATION_TIMEOUT_MS = 30_000

export type MessageMutationSync = {
  get(): Pick<SyncView, 'running' | 'organization' | 'historyGeneration' | 'historyEpoch' | 'channels'>
  subscribe(listener: (changed?: ReadonlySet<string>, records?: ReadonlyMap<string, Message[]>) => void): () => void
  historyIssue(): number | undefined
  observeHistoryResult(result: HistoryObservation, issue: number | undefined, lifetime: AccessLifetime): HistoryObservationResult | undefined
  settleHistory(channel: string, messages: Message[]): Promise<unknown>
  messageKnownDeleted?: (channel: string, messageId: string) => boolean
}

export type FetchCurrentMessageApi = (
  channelId: string,
  messageId: string,
  createdSeq: number,
  historyGeneration?: string,
  isCurrent?: () => boolean,
) => Promise<Result<Message>>

export type MutationInvalidReason =
  | 'closed'
  | 'lifetime'
  | 'stopped'
  | 'organization_unavailable'
  | 'history_reset'
  | 'channel_unavailable'
  | 'channel_archived'
  | 'channel_changed'

export type MutationValidityContext = {
  closed: boolean
  lifetime: AccessLifetime
  syncState: Pick<SyncView, 'running' | 'organization' | 'historyEpoch' | 'channels'>
  channelId: string
  historyEpoch: number
  selectedChannelId?: string | null
  isChannelRevoked?: (channelId: string) => boolean
  isChannelArchived?: (channelId: string) => boolean
}

/** Shared rule for whether an open Edit or Delete target remains valid to keep active or submit. */
export function checkMutationValidity(ctx: MutationValidityContext): MutationInvalidReason | null {
  if (ctx.closed) return 'closed'
  if (ctx.lifetime !== 'current') return 'lifetime'
  if (!ctx.syncState.running) return 'stopped'
  if (ctx.syncState.organization === 'unavailable') return 'organization_unavailable'
  if (ctx.syncState.historyEpoch !== ctx.historyEpoch) return 'history_reset'
  if (ctx.isChannelRevoked?.(ctx.channelId) || ctx.syncState.channels[ctx.channelId]?.state === 'unavailable') {
    return 'channel_unavailable'
  }
  if (ctx.isChannelArchived?.(ctx.channelId)) return 'channel_archived'
  if (ctx.selectedChannelId !== undefined && ctx.selectedChannelId !== ctx.channelId) {
    return 'channel_changed'
  }
  return null
}

/** Extracts `history_generation` from `MessageMutationResponse.message` for sync-core observation. */
export function mutationHistoryObservation(result: Result<MessageMutationResponse>): HistoryObservation {
  return result.ok
    ? { kind: 'success', ...readHistoryGeneration(result.data.message) }
    : historyObservation(result)
}

export function isStaleMutationResponse(
  decision: HistoryObservationResult | undefined,
  sync: Pick<MessageMutationSync, 'historyIssue' | 'get'>,
  issue: number | undefined,
  startEpoch: number,
): boolean {
  if (decision === 'stale') return true
  if (issue !== undefined && sync.historyIssue() !== issue) return true
  return sync.get().historyEpoch !== startEpoch
}

export function isMutationTargetDeleted(
  sync: Pick<MessageMutationSync, 'messageKnownDeleted'>,
  channelId: string,
  messageId: string,
  current?: { deleted?: boolean },
): boolean {
  return current?.deleted === true || sync.messageKnownDeleted?.(channelId, messageId) === true
}
