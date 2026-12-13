import { expect, it } from 'vitest'
import { CHANNEL_MUTE_REFUSED, CHANNEL_MUTE_RETRY, channelMuteError } from './channel-mute-error'

it('shows the refusal copy only for the mute endpoint refusal codes', () => {
  for (const [status, error] of [[400, 'dm_channel_fixed'], [404, 'channel not found'], [409, 'channel_archived']] as const) {
    expect(channelMuteError({ ok: false, kind: 'http', status, error })).toBe(CHANNEL_MUTE_REFUSED)
  }
})

it('asks for a retry, not a refusal, on transient and server failures', () => {
  expect(channelMuteError({ ok: false, kind: 'http', status: 500, error: 'internal error' })).toBe(CHANNEL_MUTE_RETRY)
  expect(channelMuteError({ ok: false, kind: 'http', status: 400, error: 'invalid input' })).toBe(CHANNEL_MUTE_RETRY)
  for (const result of [
    { ok: false, kind: 'http', status: 503, error: 'lock_contention' },
    { ok: false, kind: 'network', error: 'lock_contention' },
    { ok: false, kind: 'network' },
    { ok: false, kind: 'http', status: 401, error: 'unauthenticated' },
    { ok: false, kind: 'http', status: 404, error: 'organization_unavailable' },
    { ok: false, kind: 'busy' },
    { ok: false, kind: 'reconciling' },
    { ok: false, kind: 'inactive' },
  ] as const) {
    expect(channelMuteError(result)).not.toBe(CHANNEL_MUTE_REFUSED)
  }
  expect(channelMuteError({ ok: false, kind: 'http', status: 503, error: 'lock_contention' })).toContain('他の更新と重なった')
  expect(channelMuteError({ ok: false, kind: 'http', status: 401, error: 'unauthenticated' })).toContain('ログイン')
})
