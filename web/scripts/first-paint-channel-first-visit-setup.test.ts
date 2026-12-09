import { createHash } from 'node:crypto'
import type { APIResponse } from '@playwright/test'
import { expect, it, vi } from 'vitest'
import { applyChannelFirstVisitSetup, verifyChannelFirstVisitSetup } from './first-paint-channel-first-visit-setup.ts'
import { CHANNEL_FIRST_VISIT_ID, HOT_CHANNEL_ID, ORG_A_ID } from './first-paint-scenarios-summary.ts'

const channelsPath = `/api/v1/orgs/${ORG_A_ID}/channels`
const timelinePath = `${channelsPath}/${CHANNEL_FIRST_VISIT_ID}/timeline`
const membersPath = `/api/v1/orgs/${ORG_A_ID}/members`
const startupPath = `/api/v1/orgs/${ORG_A_ID}/startup?channel_id=${HOT_CHANNEL_ID}`

function measuredMemberApi(responses: Record<string, unknown>) {
  return { get: vi.fn(async (path: string) => {
    if (!Object.hasOwn(responses, path)) throw new Error('Unexpected setup request')
    return { status: () => 200, json: async () => responses[path] } as APIResponse
  }) }
}

it('applies SQL that inserts the channel-first-visit target and records the applied file hash', () => {
  const runSql = vi.fn<(sql: string) => void>()
  const setup = applyChannelFirstVisitSetup('channel-first-visit', runSql)

  expect(runSql).toHaveBeenCalledTimes(1)
  const [[sql]] = runSql.mock.calls
  const channelInsert = sql.match(/INSERT INTO channels\b[^;]+;/)?.[0]
  expect(channelInsert).toContain(`'${ORG_A_ID}'`)
  expect(channelInsert).toContain("'channel-51', 'public'")
  const targetKey = channelInsert?.match(/md5\('([^']+)'\)::uuid/)?.[1]
  expect(targetKey).toBeDefined()
  expect(createHash('md5').update(targetKey!).digest('hex')).toBe(CHANNEL_FIRST_VISIT_ID.replaceAll('-', ''))
  expect(setup).toEqual({
    file: 'load/hot-plans/channel-first-visit.sql',
    sha256: createHash('sha256').update(sql).digest('hex'),
  })
})

it.each(['load', 'org-switch', 'switch-back'] as const)('leaves the %s dataset without the first-visit fixture', (scenario) => {
  const runSql = vi.fn()
  expect(applyChannelFirstVisitSetup(scenario, runSql)).toBeNull()
  expect(runSql).not.toHaveBeenCalled()
})

it('stops setup when the target is absent from the measured Member’s visible Channels', async () => {
  const api = measuredMemberApi({ [channelsPath]: { channels: [] } })
  await expect(verifyChannelFirstVisitSetup(api)).rejects.toMatchObject({
    name: 'ChannelFirstVisitSetupError',
    message: expect.stringContaining('visible Channels'),
  })
  expect(api.get.mock.calls).toEqual([[channelsPath]])
})

it('requires every newest-page sender to be absent from the measured Member’s Member list', async () => {
  const responses = {
    [channelsPath]: { channels: [{ id: CHANNEL_FIRST_VISIT_ID }] },
    [timelinePath]: { authors: { identities: [] }, items: [
      { kind: 'message', message: { sender: 'sender-1' } },
      { kind: 'message', message: { sender: 'sender-2' } },
    ] },
  }
  const eligible = measuredMemberApi({
    ...responses,
    [membersPath]: { members: [{ id: 'other-member' }] },
    [startupPath]: { timeline: { channel_id: HOT_CHANNEL_ID, authors: { identities: [{ id: 'hot-sender' }] } } },
  })
  await expect(verifyChannelFirstVisitSetup(eligible)).resolves.toBeUndefined()
  expect(eligible.get.mock.calls).toEqual([[channelsPath], [timelinePath], [membersPath], [startupPath]])

  const preloaded = measuredMemberApi({ ...responses, [membersPath]: { members: [{ id: 'sender-2' }] } })
  await expect(verifyChannelFirstVisitSetup(preloaded)).rejects.toMatchObject({
    name: 'ChannelFirstVisitSetupError',
    message: expect.stringContaining('sender in the measured Member’s Member list'),
  })
})

it('rejects a newest-page sender already present in the hot Channel startup author identities', async () => {
  const api = measuredMemberApi({
    [channelsPath]: { channels: [{ id: CHANNEL_FIRST_VISIT_ID }] },
    [timelinePath]: { authors: { identities: [] }, items: [
      { kind: 'message', message: { sender: 'sender-1' } },
      { kind: 'message', message: { sender: 'sender-2' } },
    ] },
    [membersPath]: { members: [{ id: 'other-member' }] },
    [startupPath]: { timeline: { channel_id: HOT_CHANNEL_ID, authors: { identities: [
      { id: 'sender-2', name: 'Former Member', deactivated: true },
    ] } } },
  })
  await expect(verifyChannelFirstVisitSetup(api)).rejects.toMatchObject({
    name: 'ChannelFirstVisitSetupError',
    message: expect.stringContaining('startup author identities'),
  })
})
