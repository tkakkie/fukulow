import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import type { APIRequestContext } from '@playwright/test'
import type { components } from '../src/api-schema.d.ts'
import { CHANNEL_FIRST_VISIT_ID, HOT_CHANNEL_ID, ORG_A_ID, type FirstPaintScenario } from './first-paint-scenarios-summary.ts'

const setupFile = 'load/hot-plans/channel-first-visit.sql'

class ChannelFirstVisitSetupError extends Error {
  override name = 'ChannelFirstVisitSetupError'
}

export function applyChannelFirstVisitSetup(scenario: FirstPaintScenario, runSql: (sql: string) => void) {
  if (scenario !== 'channel-first-visit') return null

  try {
    const sql = readFileSync(new URL(`../../${setupFile}`, import.meta.url))
    runSql(sql.toString('utf8'))
    return { file: setupFile, sha256: createHash('sha256').update(sql).digest('hex') }
  } catch (err) {
    throw new ChannelFirstVisitSetupError(`Could not apply ${setupFile}`, { cause: err })
  }
}

export async function verifyChannelFirstVisitSetup(apiContext: Pick<APIRequestContext, 'get'>): Promise<void> {
  async function read<K extends 'ChannelList' | 'TimelinePage' | 'MemberList' | 'StartupResponse'>(
    path: string,
  ): Promise<components['schemas'][K]> {
    try {
      const res = await apiContext.get(path)
      if (res.status() !== 200) {
        throw new ChannelFirstVisitSetupError(`GET ${path} returned ${res.status()}`)
      }
      return await res.json() as components['schemas'][K]
    } catch (err) {
      if (err instanceof ChannelFirstVisitSetupError) throw err
      throw new ChannelFirstVisitSetupError(`Could not read GET ${path}`, { cause: err })
    }
  }

  const channelsPath = `/api/v1/orgs/${ORG_A_ID}/channels`
  const channels = await read<'ChannelList'>(channelsPath)
  if (!Array.isArray(channels?.channels) || !channels.channels.some((channel) => channel?.id === CHANNEL_FIRST_VISIT_ID)) {
    throw new ChannelFirstVisitSetupError('Target Channel is missing from the measured Member’s visible Channels')
  }

  const page = await read<'TimelinePage'>(`${channelsPath}/${CHANNEL_FIRST_VISIT_ID}/timeline`)
  if (!Array.isArray(page?.items) || page.items.length === 0) {
    throw new ChannelFirstVisitSetupError('Target Channel has no newest timeline page with Messages')
  }

  const directory = await read<'MemberList'>(`/api/v1/orgs/${ORG_A_ID}/members`)
  if (!Array.isArray(directory?.members) || directory.members.some((member) => typeof member?.id !== 'string')) {
    throw new ChannelFirstVisitSetupError('Measured Member’s Member list is invalid')
  }
  const memberIds = new Set(directory.members.map((member) => member.id))
  const senderIds = new Set<string>()
  for (const item of page.items) {
    if (item?.kind !== 'message' || typeof item.message?.sender !== 'string' || !item.message.sender) {
      throw new ChannelFirstVisitSetupError('Target Channel newest timeline page contains an item without a Message sender')
    }
    if (memberIds.has(item.message.sender)) {
      throw new ChannelFirstVisitSetupError('Target Channel newest timeline page has a sender in the measured Member’s Member list')
    }
    senderIds.add(item.message.sender)
  }

  const startup = await read<'StartupResponse'>(`/api/v1/orgs/${ORG_A_ID}/startup?channel_id=${HOT_CHANNEL_ID}`)
  const identities = startup?.timeline?.authors?.identities
  if (!Array.isArray(identities) || identities.some((identity) => typeof identity?.id !== 'string')) {
    throw new ChannelFirstVisitSetupError('Hot Channel startup author identities are invalid')
  }
  if (identities.some((identity) => senderIds.has(identity.id))) {
    throw new ChannelFirstVisitSetupError('Target Channel newest timeline page has a sender in the hot Channel startup author identities')
  }
}
