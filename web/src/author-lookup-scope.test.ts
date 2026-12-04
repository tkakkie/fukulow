import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { channel, fakeNetwork, ok, record, settle } from './adapter-test-helpers.svelte'
import type { DisplayIdentity, Result, lookupAuthors } from './api'
import { watchAuthorScope } from './author-lookup-scope'
import { createAuthors } from './authors'
import { createSession } from './session'

const historyGeneration = '00000000-0000-4000-8000-000000000515'
const identity = (id: string, name = id): DisplayIdentity => ({ id, name, deactivated: false })

function setup() {
  const net = fakeNetwork()
  const options = net.options()
  const session = createSession({ selfId: 'me', onEnded: vi.fn(), ...options,
    sync: { ...options.sync, random: () => 0 },
  })
  const finishes: ((result: Result<{ identities: DisplayIdentity[] }>) => void)[] = []
  const lookup = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishes.push(resolve) }))
  const authors = createAuthors('org', vi.fn(), vi.fn(), lookup)
  const stop = watchAuthorScope(session.channels, session.sync, authors)
  net.pages.c1 = ok({ history_generation: historyGeneration, as_of_seq: 1, observed_seq: 1, has_more: false, messages: [record(1, 'c1')] })
  net.socket.onReady()
  net.lists[0].resolve(ok({ history_generation: historyGeneration, channels: [channel('c1'), channel('c2')] }))
  return {
    net, session, authors, lookup,
    async start(ids = ['alice']) {
      await settle()
      expect(net.subscribeCount('c1')).toBe(1)
      authors.watch(ids, 'c1')
      await settle()
      expect(lookup).toHaveBeenCalledExactlyOnceWith('org', { ids })
    },
    resolve(index: number, ...identities: DisplayIdentity[]) { finishes[index](ok({ identities })) },
    close() { stop(); authors.close(); session.close() },
  }
}

describe('sender lookup scope', () => {
  let w: ReturnType<typeof setup>
  beforeEach(() => { vi.useFakeTimers(); w = setup() })
  afterEach(() => { w.close(); vi.useRealTimers() })

  it('retries only the IDs omitted by a lookup carried across initial confirmation', async () => {
    await w.start(['alice', 'bob'])
    w.net.subscribed('c1', 1)
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(1)
    expect(w.authors.isPending('bob')).toBe(true)

    w.resolve(0, identity('alice'))
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)
    expect(w.lookup).toHaveBeenLastCalledWith('org', { ids: ['bob'] })
    expect(w.authors.isPending('bob')).toBe(true)
    w.resolve(1)
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)
    expect(w.authors.isPending('bob')).toBe(false)
    expect(w.authors.get().get('alice')).toEqual(identity('alice'))
  })

  it('fences the prior lookup before the replacement connection confirms', async () => {
    await w.start()
    const oldSocket = w.net.socket
    oldSocket.onClose(1006)
    await vi.advanceTimersByTimeAsync(1)
    expect(w.net.socket).not.toBe(oldSocket)
    w.net.socket.onReady()
    w.resolve(0, identity('alice', 'old socket'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)

    w.net.subscribed('c1', 1)
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)
    w.resolve(1, identity('alice'))
    await settle()
    expect(w.authors.get().get('alice')).toEqual(identity('alice'))
  })

  it('fences a pending lookup when the next Channel has the same sender', async () => {
    await w.start()
    w.session.channels.selectHint('c2')
    await settle()
    expect(w.net.subscribeCount('c2')).toBe(1)
    expect(w.lookup).toHaveBeenCalledTimes(1)
    w.authors.watch(['alice'], 'c2')
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)
    w.resolve(0, identity('alice', 'old selection'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)
    w.resolve(1, identity('alice'))
    await settle()
    expect(w.authors.get().get('alice')).toEqual(identity('alice'))
  })

  it('fences a pending lookup on Channel access loss', async () => {
    await w.start()
    w.net.subscribed('c1', 1)
    w.net.event({ type: 'channel_access_lost', channel_id: 'c1' })
    expect(w.session.sync.get().channels.c1.state).toBe('unavailable')
    w.resolve(0, identity('alice'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)
    expect(w.lookup).toHaveBeenCalledTimes(1)
  })

  it('fences a pending lookup on an Organization Channel revocation notice', async () => {
    await w.start()
    w.net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
    w.resolve(0, identity('alice'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)
    expect(w.lookup).toHaveBeenCalledTimes(1)
  })

  it('fences a pending lookup when initial confirmation clamps the cursor', async () => {
    await w.start()
    w.net.subscribed('c1', 0)
    w.resolve(0, identity('alice'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)
    expect(w.net.subscribeCount('c1')).toBe(2)
  })

  it('fences a pending lookup when the Organization history generation changes', async () => {
    await w.start()
    const socket = w.net.socket
    w.net.event({ type: 'subscribed', channel_id: 'c1', caught_up_seq: 1,
      history_generation: '00000000-0000-4000-8000-000000001043',
    })
    expect(w.net.socket).not.toBe(socket)
    w.resolve(0, identity('alice'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)
  })

  it('fences a carried lookup when the Member list replaces its identities', async () => {
    await w.start()
    w.net.subscribed('c1', 1)
    w.authors.replaceMembers([{ id: 'alice', name: 'directory', role: 'member' }])
    w.resolve(0, identity('alice', 'old lookup'))
    await settle()
    expect(w.authors.get().get('alice')?.name).toBe('directory')
    expect(w.lookup).toHaveBeenCalledTimes(1)
  })

  it('fences a pending lookup when Channel access is revoked while away on another Channel', async () => {
    await w.start()
    w.session.channels.selectHint('c2')
    await settle()
    // Start a fresh lookup while away on c2 so Channel switching cannot be what fences it.
    w.authors.watch(['alice'], 'c2')
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)
    w.net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
    await settle()
    w.resolve(1, identity('alice', 'revoked-while-away'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)
  })

  it('rejects a pre-revoke author lookup response after revoke then re-grant while accepting the post-regrant lookup', async () => {
    await w.start()
    w.net.subscribed('c1', 1)
    w.net.event({ type: 'channel_access_lost', channel_id: 'c1' })
    expect(w.session.sync.get().channels.c1.state).toBe('unavailable')

    // Re-grant and explicit re-selection starts a fresh lookup.
    w.session.channels.select('c1')
    await settle()
    w.net.subscribed('c1', 1)
    w.authors.watch(['alice'], 'c1')
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)

    // Pre-revoke response arrives late and must be rejected.
    w.resolve(0, identity('alice', 'pre-revoke'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)

    // Post-regrant response is accepted.
    w.resolve(1, identity('alice', 'post-regrant'))
    await settle()
    expect(w.authors.get().get('alice')?.name).toBe('post-regrant')
  })

  it('re-issues a fresh authorized lookup after an unrelated revoke even when directory refresh fails', async () => {
    await w.start()
    w.session.channels.selectHint('c2')
    await settle()
    w.net.subscribed('c2', 1)
    w.authors.watch(['alice'], 'c2')
    await settle()
    expect(w.lookup).toHaveBeenCalledTimes(2)

    // Unrelated Channel c1 is revoked while active Channel c2 has an in-flight lookup.
    // Directory refresh fails (replaceMembers is never called), so recovery cannot depend on it.
    w.net.event({ type: 'channel_access_revoked', channel_id: 'c1' })
    await settle()

    // Late pre-revoke response must still be rejected by the fence.
    w.resolve(1, identity('alice', 'pre-revoke'))
    await settle()
    expect(w.authors.get().has('alice')).toBe(false)

    // A fresh authorized lookup was issued and relabels alice.
    expect(w.lookup).toHaveBeenCalledTimes(3)
    w.resolve(2, identity('alice', 'post-revoke-fresh'))
    await settle()
    expect(w.authors.get().get('alice')?.name).toBe('post-revoke-fresh')
  })
})
