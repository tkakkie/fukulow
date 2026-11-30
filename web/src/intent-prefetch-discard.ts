import type { Message } from './api'
import type { SyncView } from './protocol-types'

export function shouldDiscardIntent(
  previous: SyncView,
  state: SyncView,
  records: ReadonlyMap<string, readonly Message[]> | undefined,
  channel: string,
): boolean {
  const before = previous.channels[channel], next = state.channels[channel]
  return !state.running || !state.connected || state.session !== 'signed_in' || state.organization !== 'available' ||
    previous.historyGeneration !== state.historyGeneration || previous.historyEpoch !== state.historyEpoch ||
    (before?.watched === true && !next?.watched) || next?.state === 'unavailable' ||
    Boolean(before && next && (before.versionEpoch !== next.versionEpoch || before.mutationSeq !== next.mutationSeq)) ||
    (records?.get(channel)?.some(message => message.deleted) ?? false)
}
