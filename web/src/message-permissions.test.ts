import { describe, expect, it } from 'vitest'
import type { Channel, DmDiscovery, Message } from './api'
import { canDeleteAnyMessage, canDeleteMessage, canEditMessage } from './message-permissions'

const baseCaps: Channel['capabilities'] = {
  can_add_members: { allowed: false },
  can_remove_members: { allowed: false },
  can_manage_managers: { allowed: false },
  can_leave: { allowed: true },
  can_rename: { allowed: false },
  can_archive: { allowed: false },
}

const channel = (overrides: Partial<Channel> = {}): Channel => ({
  id: 'c1',
  kind: 'channel', description: null,
  name: 'general',
  visibility: 'public',
  archived: false,
  capabilities: baseCaps,
  ...overrides,
})

const dm = (active = true): DmDiscovery => ({
  id: 'dm1',
  kind: 'dm',
  peer: { id: 'peer1', name: 'Bob', active },
})

const msg = (sender: string, deleted = false): Pick<Message, 'sender' | 'deleted'> => ({ sender, deleted })

describe('message-permissions (#287)', () => {
  it('hides Edit and Delete whenever writesEnabled is false', () => {
    expect(canEditMessage({ writesEnabled: false, message: msg('me'), selfId: 'me' })).toBe(false)
    expect(canDeleteMessage({ writesEnabled: false, message: msg('me'), selfId: 'me', canDeleteAny: true })).toBe(false)
  })

  it('allows Edit only for own non-deleted Messages in active available Channels without DM send block', () => {
    expect(canEditMessage({ writesEnabled: true, message: msg('me'), selfId: 'me' })).toBe(true)
    expect(canEditMessage({ writesEnabled: true, message: msg('other'), selfId: 'me' })).toBe(false)
    expect(canEditMessage({ writesEnabled: true, message: msg('me', true), selfId: 'me' })).toBe(false)
    expect(canEditMessage({ writesEnabled: true, message: msg('me'), selfId: '' })).toBe(false)
    expect(canEditMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', archived: true })).toBe(false)
    expect(canEditMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', archiveStatePending: true })).toBe(false)
    expect(canEditMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', unavailable: true })).toBe(false)
    expect(canEditMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', dmSendDisabled: true })).toBe(false)
  })

  it('derives any-message Delete rights from Owner/Admin or private-Channel manager capabilities, never in DMs or Guests', () => {
    expect(canDeleteAnyMessage({ channel: channel(), role: 'owner' })).toBe(true)
    expect(canDeleteAnyMessage({ channel: channel(), role: 'admin' })).toBe(true)
    expect(canDeleteAnyMessage({ channel: channel(), role: 'member' })).toBe(false)
    expect(canDeleteAnyMessage({ channel: channel(), role: 'guest' })).toBe(false)
    expect(
      canDeleteAnyMessage({
        channel: channel({
          visibility: 'private',
          capabilities: { ...baseCaps, can_manage_managers: { allowed: true } },
        }),
        role: 'member',
      }),
    ).toBe(true)
    expect(
      canDeleteAnyMessage({
        channel: channel({
          visibility: 'private',
          capabilities: { ...baseCaps, can_manage_managers: { allowed: true } },
        }),
        role: 'guest',
      }),
    ).toBe(false)
    expect(canDeleteAnyMessage({ channel: dm(true), role: 'owner' })).toBe(false)
    expect(canDeleteAnyMessage({ channel: dm(true), role: 'admin' })).toBe(false)
    expect(canDeleteAnyMessage({ channel: channel(), role: 'owner', archived: true })).toBe(false)
    expect(canDeleteAnyMessage({ channel: channel(), role: 'owner', archiveStatePending: true })).toBe(false)
    expect(canDeleteAnyMessage({ channel: channel(), role: 'owner', unavailable: true })).toBe(false)
  })

  it('allows Delete for own Messages even with inactive DM peer, and for others only when canDeleteAny', () => {
    // Inactive DM peer: Edit is off (tested above), Delete stays on for own Messages.
    expect(canDeleteMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', canDeleteAny: false })).toBe(true)
    expect(canDeleteMessage({ writesEnabled: true, message: msg('other'), selfId: 'me', canDeleteAny: false })).toBe(false)
    expect(canDeleteMessage({ writesEnabled: true, message: msg('other'), selfId: 'me', canDeleteAny: true })).toBe(true)
    expect(canDeleteMessage({ writesEnabled: true, message: msg('me', true), selfId: 'me', canDeleteAny: true })).toBe(false)
    expect(canDeleteMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', archived: true })).toBe(false)
    expect(canDeleteMessage({ writesEnabled: true, message: msg('me'), selfId: 'me', unavailable: true })).toBe(false)
  })
})
