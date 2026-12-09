import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import type { ChannelList, InitialTimelineResponse, TimelinePage } from '../../web/src/api-schema.d.ts'

const seedId = (key: string) => createHash('md5').update(key).digest('hex')
  .replace(/^(........)(....)(....)(....)/, '$1-$2-$3-$4-')

export const org = '00000000-0000-4000-8000-00000000000a'
export const member = 'm2@a.invalid'
const memberId = seedId('user-a-2')
export const channels = [2, 3].map((number) => {
  const read = number === 2 ? 1900 : 1995
  return { id: seedId(`chan-a-${number}`), name: `channel-${number}`, read,
    expectedMessage: seedId(`msg-a-${number}-${read + 1}`), latestMessage: seedId(`msg-a-${number}-2000`) }
})

export async function resetFixture(sql: (statement: string) => string, get: (path: string) => Promise<unknown>) {
  const updated = sql(`UPDATE channel_read_positions AS p SET read_seq = expected.read_seq
    FROM (VALUES ${channels.map(({ id, read }) => `('${id}'::uuid, ${read})`).join(', ')}) AS expected(id, read_seq)
    WHERE p.organization_id = '${org}' AND p.member_id = '${memberId}' AND p.channel_id = expected.id
    RETURNING p.channel_id;`)
  assert.equal(updated.split('\n').filter(Boolean).length, channels.length, 'Seeded read positions missing')
  const base = `/api/v1/orgs/${org}`
  const list = await get(`${base}/channels`) as ChannelList
  for (const { id, name, read, expectedMessage, latestMessage } of channels) {
    const { timeline } = await get(`${base}/initial-timeline?channel_id=${id}`) as InitialTimelineResponse
    const channel = list.channels.find(channel => channel.id === id)
    assert.ok(timeline && timeline.channel_id === id && timeline.channel.name === name)
    assert.equal(channel?.read_seq, read)
    assert.equal(channel?.main_unread_count, 2000 - read)
    assert.equal(timeline.read_seq, read)
    const { page } = timeline
    assert.equal(page.as_of_seq, 2000)
    assert.equal(page.observed_seq, 2000)
    assert.equal(page.items.length, 50)
    const latest = page.items.at(-1)
    assert.ok(latest?.kind === 'message' && latest.message.id === latestMessage)
    assert.equal(page.items.some(item => item.kind === 'message' && item.message.id === expectedMessage), read === 1995)
    const first = await get(`${base}/channels/${id}/timeline?as_of_seq=2000&after_position=${read}&limit=1&history_generation=${page.history_generation}`) as TimelinePage
    assert.ok(first.items.length === 1 && first.items[0].kind === 'message' &&
      first.items[0].message.id === expectedMessage && first.items[0].message.created_seq === read + 1)
  }
}
