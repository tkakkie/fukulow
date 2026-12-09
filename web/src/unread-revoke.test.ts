import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ChannelList, Result } from './api'
import { deferred, flush, msg, ok, row, unreadClient } from './unread-test-helpers'

const generation = '00000000-0000-4000-8000-000000000515'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('A9 revoke prevents recreating Unread entries from sync, frozen Topic evidence or a late list refresh', async () => {
  const c = unreadClient()
  try {
    c.unreadApi.listChannels.mockResolvedValueOnce(ok({
      history_generation: generation,
      channels: [
        row({ id: 'A', as_of_seq: 3, read_seq: 0, main_unread_count: 1, unread_count: 3 }),
        row({ id: 'B', as_of_seq: 1, read_seq: 0, main_unread_count: 1, unread_count: 1 }),
      ],
    }))
    await c.boot()
    await flush()
    expect(c.unread.get('A').unreadCount).toBe(3)

    const lateList = deferred<Result<ChannelList>>()
    c.unreadApi.listChannels.mockReturnValueOnce(lateList.promise)
    const refreshing = c.unread.refresh()
    await flush()

    // Revoke A: entry is deleted and stays fenced despite still-watched sync, frozen Topic and late list.
    c.sync.channelAccess.revoke('A')
    c.unread.activityRevoke('A')
    expect(c.unread.get('A')).toMatchObject({ unreadCount: null, mentionUnreadCount: null, stopped: true, topics: {} })

    c.event(msg(4, null, 'other', 'A'))
    await c.unread.enter({ channel: 'A', topicId: null })
    await flush()
    expect(c.unread.get('A')).toMatchObject({ unreadCount: null, stopped: true, entry: null })

    lateList.resolve(ok({
      history_generation: generation,
      channels: [
        row({ id: 'A', as_of_seq: 3, read_seq: 0, main_unread_count: 5, unread_count: 5 }),
        row({ id: 'B', as_of_seq: 2, read_seq: 0, main_unread_count: 2, unread_count: 2 }),
      ],
    }))
    await refreshing
    expect(c.unread.get('A')).toMatchObject({ unreadCount: null, mentionUnreadCount: null, stopped: true, main: { position: null, unreadCount: null } })
    expect(c.unread.get('B').unreadCount).toBe(2)
  } finally {
    await c.sync.close()
  }
})

it('re-grant after A9 revoke discards a late pre-revoke Channel list baseline and accepts only fresh baselines', async () => {
  const c = unreadClient()
  try {
    c.rows[0] = row({ id: 'A', as_of_seq: 3, read_seq: 0, main_unread_count: 4, unread_count: 4 })
    await c.boot()
    await flush()
    expect(c.unread.get('A').unreadCount).toBe(4)

    const preRevokeList = deferred<Result<ChannelList>>()
    c.unreadApi.listChannels.mockReturnValueOnce(preRevokeList.promise)
    const oldRefresh = c.unread.refresh()
    await flush()

    c.sync.channelAccess.revoke('A')
    c.unread.activityRevoke('A')
    expect(c.unread.get('A').unreadCount).toBeNull()

    c.topicsApi.listTimeline.mockResolvedValueOnce(ok({ authors: { identities: [] }, history_generation: generation, as_of_seq: 10, observed_seq: 10, items: [], has_more: false }))
    c.unreadApi.listChannels.mockResolvedValueOnce(ok({
      history_generation: generation,
      channels: [row({ id: 'A', as_of_seq: 10, read_seq: 10, main_unread_count: 0, unread_count: 0 })],
    }))
    c.sync.channelAccess.grant('A')
    c.unread.activityAccess('A')
    await flush()

    // Pre-revoke list resolves after re-grant: must NOT install pre-revoke count 9.
    // The queued post-regrant refresh then runs and installs only the fresh baseline (as_of_seq: 10, unreadCount: 0).
    preRevokeList.resolve(ok({
      history_generation: generation,
      channels: [row({ id: 'A', as_of_seq: 12, read_seq: 0, main_unread_count: 9, unread_count: 9 })],
    }))
    await oldRefresh
    await flush()
    expect(c.unread.get('A')).toMatchObject({ asOfSeq: 10, unreadCount: 0, main: { position: 10, unreadCount: 0 } })
  } finally {
    await c.sync.close()
  }
})

it('A9 revoke before the next microtask cancels queued Unread transport calls', async () => {
  const c = unreadClient()
  try {
    c.rows[0] = row({ id: 'A', as_of_seq: 3, read_seq: 0, main_unread_count: 1, unread_count: 3 })
    await c.boot()
    await flush()

    // Enter Topic 'T' (which contains seq 2 with read_seq 0) so presented([2]) actually queues markRead.
    const topicVisit = await c.enter('T')
    expect(topicVisit).not.toBeNull()
    expect(c.unread.get('A').topics.T).toMatchObject({ position: 0, unreadCount: 1 })
    const summaryCallsBefore = c.unreadApi.getTopicSummary.mock.calls.length
    const markCallsBefore = c.unreadApi.markRead.mock.calls.length

    c.unread.presented(topicVisit, [2])
    const enteringTopic = c.unread.enter({ channel: 'A', topicId: 'T1' })
    // Deliver A9 synchronously before the deferred microtask dispatches markRead / getTopicSummary.
    c.sync.channelAccess.revoke('A')
    c.unread.activityRevoke('A')
    await enteringTopic
    await flush()

    expect(c.unreadApi.getTopicSummary).toHaveBeenCalledTimes(summaryCallsBefore)
    expect(c.unreadApi.markRead).toHaveBeenCalledTimes(markCallsBefore)
  } finally {
    await c.sync.close()
  }
})
