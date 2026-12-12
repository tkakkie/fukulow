import { isOrganizationUnavailable, isSessionEnded } from './api'
import { sectionWriteError } from './section-ui'
import type { SectionResult } from './sections'

export const CHANNEL_MUTE_REFUSED = 'このチャンネルはミュートできません。'
export const CHANNEL_MUTE_RETRY = 'ミュートを変更できませんでした。少し待ってからもう一度お試しください。'

/** Only the mute endpoint's refusal codes (`docs/spec/sections.md` Q11) say the Channel cannot be muted. */
function isMuteRefusal(result: Extract<SectionResult<unknown>, { ok: false }>) {
  return result.kind === 'http' && (
    (result.status === 400 && result.error === 'dm_channel_fixed') ||
    (result.status === 404 && result.error === 'channel not found') ||
    (result.status === 409 && result.error === 'channel_archived'))
}

/** Polite Japanese message for a failed mute write; transient failures ask for a retry instead of a refusal. */
export function channelMuteError(result: Extract<SectionResult<unknown>, { ok: false }>): string {
  if (isMuteRefusal(result)) return CHANNEL_MUTE_REFUSED
  if (result.kind === 'http' && result.error !== 'lock_contention' &&
      !isSessionEnded(result) && !isOrganizationUnavailable(result)) return CHANNEL_MUTE_RETRY
  return sectionWriteError(result)
}
