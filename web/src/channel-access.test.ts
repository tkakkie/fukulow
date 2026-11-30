import { expect, it, vi } from 'vitest'
import { createChannelAccess } from './channel-access'

it('tracks per-Channel revoked state, monotonic generations and multi-Channel capture fences', () => {
  const access = createChannelAccess()
  const changes: unknown[] = []
  const stop = access.subscribe(change => changes.push(change))

  expect(access.isRevoked('A')).toBe(false)
  expect(access.generation('A')).toBe(0)
  expect(access.isCurrent('A', 0)).toBe(true)

  const preRevokeSnapshot = access.capture()
  expect(preRevokeSnapshot.isCurrent('A')).toBe(true)
  expect(preRevokeSnapshot.isCurrent('B')).toBe(true)

  const gen1 = access.revoke('A')
  expect(gen1).toBe(1)
  expect(access.isRevoked('A')).toBe(true)
  expect(access.isRevoked('B')).toBe(false)
  expect(access.isCurrent('A', 0)).toBe(false)
  expect(access.isCurrent('A', 1)).toBe(false)
  expect(preRevokeSnapshot.isCurrent('A')).toBe(false)
  expect(preRevokeSnapshot.isCurrent('B')).toBe(true)

  const gen2 = access.grant('A')
  expect(gen2).toBe(2)
  expect(access.isRevoked('A')).toBe(false)
  expect(access.isCurrent('A', 0)).toBe(false)
  expect(access.isCurrent('A', 1)).toBe(false)
  expect(access.isCurrent('A', 2)).toBe(true)
  expect(preRevokeSnapshot.isCurrent('A')).toBe(false)
  expect(preRevokeSnapshot.isCurrent('B')).toBe(true)

  const redundantGen = access.grant('A')
  expect(redundantGen).toBe(2)
  expect(access.generation('A')).toBe(2)
  expect(access.isCurrent('A', 2)).toBe(true)

  access.revoke('B')
  access.clearRevoked('B')
  expect(access.isRevoked('B')).toBe(false)
  expect(access.generation('B')).toBe(2)
  expect(access.isCurrent('B', 0)).toBe(false)
  expect(access.isCurrent('B', 2)).toBe(true)

  const listener = vi.fn()
  access.subscribe(listener)
  access.clearRevoked('B')
  expect(listener).not.toHaveBeenCalled()

  expect(changes).toEqual([
    { channelId: 'A', revoked: true, wasRevoked: false, generation: 1, kind: 'revoke' },
    { channelId: 'A', revoked: false, wasRevoked: true, generation: 2, kind: 'grant' },
    { channelId: 'A', revoked: false, wasRevoked: false, generation: 2, kind: 'grant' },
    { channelId: 'B', revoked: true, wasRevoked: false, generation: 1, kind: 'revoke' },
    { channelId: 'B', revoked: false, wasRevoked: true, generation: 2, kind: 'clear' },
  ])
  stop()
  access.reset()
  expect(access.isRevoked('A')).toBe(false)
  expect(access.generation('A')).toBe(0)
})

it('defer skips the transport call when access is revoked or advances before the microtask runs', async () => {
  const access = createChannelAccess()
  const run = vi.fn(async () => 'live')

  const okResult = await access.defer('A', access.generation('A'), run, 'fallback')
  expect(okResult).toBe('live')
  expect(run).toHaveBeenCalledTimes(1)

  const revokedPromise = access.defer('A', access.generation('A'), run, 'fallback')
  access.revoke('A')
  expect(await revokedPromise).toBe('fallback')
  expect(run).toHaveBeenCalledTimes(1)

  access.grant('A')
  const redundantGrantPromise = access.defer('A', access.generation('A'), run, 'fallback')
  access.grant('A')
  expect(await redundantGrantPromise).toBe('live')
  expect(run).toHaveBeenCalledTimes(2)

  const staleGenPromise = access.defer('A', access.generation('A'), run, 'fallback')
  access.revoke('A')
  access.grant('A')
  expect(await staleGenPromise).toBe('fallback')
  expect(run).toHaveBeenCalledTimes(2)
})
