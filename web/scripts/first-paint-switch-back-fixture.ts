// Check seeded access and manage the private Channel Membership used by the revoked control.
import { createHash } from 'node:crypto'
import type { APIRequestContext } from '@playwright/test'
import type { Channel, Identity, operations } from '../src/api-schema.d.ts'
import { HOT_CHANNEL_ID, ORG_A_ID } from './first-paint-scenarios-summary.ts'

// The access switch-back scenarios measure only these two #1183 arms; any other FIRST_PAINT_SOURCE_SHA is refused.
// To reuse them on new revisions: change this pin in a reviewed PR, re-check that the seed still has public
// channel-1 and private channel-41 with a non-Guest Member, rehearse every cell, and re-pin runs/fp-gate.sh to the
// matching first-paint-eligibility.ts. Results from different pins are not comparable.
export const CONFIRMED_SWITCH_BACK_ARMS = {
  before: '76092d844f8bac7e21f52a97d9c4e267aa1972da',
  after: '22949574f1f3cfe858be9af22f4b0b26a1cf2fc3',
} as const
export type SwitchBackArm = keyof typeof CONFIRMED_SWITCH_BACK_ARMS

function seedUuid(name: string): string {
  const hash = createHash('md5').update(name).digest('hex')
  return [hash.slice(0, 8), hash.slice(8, 12), hash.slice(12, 16), hash.slice(16, 20), hash.slice(20)].join('-')
}

const MEMBER_ID = seedUuid('user-a-2')
export const SEED_OWNER_EMAIL = 'm1@a.invalid'
export const PRIVATE_CHANNEL_NUMBER = 41
export const PRIVATE_CHANNEL_ID = seedUuid(`chan-a-${PRIVATE_CHANNEL_NUMBER}`)
export const ORDINARY_CHANNEL_MESSAGE_COUNT = 2_000
const ORG_PATH = `/api/v1/orgs/${ORG_A_ID}`
const PRIVATE_CHANNEL_PATH = `${ORG_PATH}/channels/${PRIVATE_CHANNEL_ID}`

export function seedMessageIds(channel: number): string[] {
  return Array.from({ length: ORDINARY_CHANNEL_MESSAGE_COUNT }, (_, i) => seedUuid(`msg-a-${channel}-${i + 1}`))
}

export function assertConfirmedAccess(role: Identity['member']['role'], visibility: Channel['visibility']) {
  if (role !== 'owner' && role !== 'admin' && role !== 'member') throw new Error('confirmed_member_is_guest')
  if (visibility !== 'public') throw new Error('confirmed_channel_not_public')
}

export async function verifySwitchBackAccess(member: Pick<APIRequestContext, 'get'>, revoked: boolean) {
  const channelId = revoked ? PRIVATE_CHANNEL_ID : HOT_CHANNEL_ID
  const me = await member.get(`${ORG_PATH}/me`)
  const channel = await member.get(`${ORG_PATH}/channels/${channelId}`)
  if (me.status() !== 200 || channel.status() !== 200) throw new Error('seed_access_read_failed')
  const { member: identity } = await me.json() as Identity
  const { visibility } = await channel.json() as Channel
  if (identity.id !== MEMBER_ID) throw new Error('unexpected_seed_member')
  if (revoked) {
    if (visibility !== 'private') throw new Error('revoked_channel_not_private')
  } else {
    assertConfirmedAccess(identity.role, visibility)
  }
  return { channelId, visibility, role: identity.role }
}

export function createRevokedMembership(
  owner: Pick<APIRequestContext, 'delete' | 'post'>,
  member: Pick<APIRequestContext, 'get'>,
) {
  const membershipPath = `${PRIVATE_CHANNEL_PATH}/members`
  return {
    async assertPresent() {
      const access = await member.get(PRIVATE_CHANNEL_PATH)
      if (access.status() !== 200) throw new Error('initial_membership_missing')
    },
    async revoke() {
      const removed = await owner.delete(`${membershipPath}/${MEMBER_ID}`)
      if (removed.status() !== 204) throw new Error('membership_revoke_failed')
      const access = await member.get(PRIVATE_CHANNEL_PATH)
      if (access.status() !== 404) throw new Error('membership_denial_not_confirmed')
    },
    async restore() {
      const data: operations['add']['requestBody']['content']['application/json'] = { member_id: MEMBER_ID }
      const restored = await owner.post(membershipPath, { data })
      if (restored.status() !== 204) throw new Error('membership_restore_failed')
      const access = await member.get(PRIVATE_CHANNEL_PATH)
      if (access.status() !== 200) throw new Error('membership_restore_not_confirmed')
    },
  }
}

export type RevokedMembership = ReturnType<typeof createRevokedMembership>
