import { vi } from 'vitest'
import * as api from './api'
import type { Channel, Identity, Message, TimelinePage } from './api'
import { msg, ok } from './topic-test-helpers'
import { fakeNetwork, settle } from './adapter-test-helpers.svelte'

export const GEN = '00000000-0000-4000-8000-000000000515'
export const GEN_2 = '00000000-0000-4000-8000-000000000516'

export const channelMsg = (channelId: string, seq: number, topic: string | null = null, generation = GEN): Message => ({
  ...msg(seq, topic),
  history_generation: generation,
  channel_id: channelId,
  id: `${channelId}-id${seq}`,
  client_message_id: `${channelId}-auto-${seq}`,
})

export const pageFor = (channelId: string, from: number, count: number, generation = GEN): TimelinePage => {
  const items = Array.from({ length: count }, (_, i) => ({
    kind: 'message' as const,
    message: channelMsg(channelId, from + i, null, generation),
  }))
  return {
    authors: { identities: [] },
    history_generation: generation,
    as_of_seq: from + count - 1,
    observed_seq: from + count - 1,
    has_more: from > 1,
    items,
  }
}

export const memberIdentity = (role: api.Role = 'member'): Identity => ({
  organization: {
    organization_id: 'org-1',
    name: 'Org 1',
    capabilities: {
      can_create_channels: { allowed: role !== 'guest' },
      can_invite: { allowed: role === 'owner' || role === 'admin' },
      can_deactivate_members: { allowed: role === 'owner' || role === 'admin' },
      can_manage_roles: { allowed: role === 'owner' || role === 'admin' },
    },
  },
  member: { id: 'me', name: '自分', role },
})

export async function establishFreshAccess(net: ReturnType<typeof fakeNetwork>, channels: Channel[], role: api.Role = 'member') {
  const meSpy = vi.spyOn(api, 'getOrganizationMe').mockResolvedValueOnce(ok(memberIdentity(role)))
  try {
    const listsBefore = net.lists.length
    net.event({ type: 'members_changed' })
    net.event({ type: 'channel_list_changed' })
    await vi.advanceTimersByTimeAsync(250)
    await settle()
    if (net.lists.length > listsBefore) {
      net.lists.at(-1)!.resolve(ok({ history_generation: GEN, channels }))
    }
    await settle()
  } finally {
    meSpy.mockRestore()
  }
}
