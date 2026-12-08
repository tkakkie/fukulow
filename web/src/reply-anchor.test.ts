import { describe, expect, it } from 'vitest'
import {
  REPLY_NO_LIVE_MESSAGE_REASON,
  resolvePostDeleteFocusId,
  resolveReplySendTarget,
} from './reply-anchor'

const live = (id: string) => ({ id, deleted: false })
const del = (id: string) => ({ id, deleted: true })

describe('resolveReplySendTarget (#287)', () => {
  it('targets the opened anchor while it is live', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'm1',
      anchor: live('m1'),
      messages: [live('m1'), live('m2')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: true,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(res).toEqual({ status: 'ready', targetId: 'm1', recovered: false })
  })

  it('recovers to the newest live Message when the chain tail is completely loaded', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'root',
      anchor: del('root'),
      messages: [del('root'), live('r1'), live('r2')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(res).toEqual({ status: 'ready', targetId: 'r2', recovered: true })
  })

  it('never guesses newest live from a partly loaded tail (hasMore or hasNewer)', () => {
    const withMore = resolveReplySendTarget({
      anchorMessageId: 'root',
      anchor: del('root'),
      messages: [del('root'), live('r1')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: true,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(withMore).toEqual({ status: 'loading', action: 'load_latest' })

    const withNewer = resolveReplySendTarget({
      anchorMessageId: 'root',
      anchor: del('root'),
      messages: [del('root'), live('r1')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: true,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(withNewer).toEqual({ status: 'loading', action: 'load_latest' })
  })

  it('checks older pages before concluding none live when hasOlder is true', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'd5',
      anchor: del('d5'),
      messages: [],
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: false,
      hasOlder: true,
      moveInvalidated: false,
      error: false,
    })
    expect(res).toEqual({ status: 'loading', action: 'load_older' })
  })

  it('disables sending with a short reason when no live Message remains in the chain', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'root',
      anchor: del('root'),
      messages: [del('root')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(res).toEqual({ status: 'none_live', reason: REPLY_NO_LIVE_MESSAGE_REASON })
  })

  it('recovers away from a parent proven deleted by 409 message_deleted before the event arrives', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'r2',
      anchor: live('r2'),
      messages: [live('root'), live('r1'), live('r2')],
      deletedTargetIds: new Set(['r2']),
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(res).toEqual({ status: 'ready', targetId: 'r1', recovered: true })
  })

  it('keeps an unpaged unknown cold descendant as send target until known deleted, recovers when known deleted or absent from a fully loaded chain', () => {
    const unpagedUnknown = resolveReplySendTarget({
      anchorMessageId: 'desc-2',
      anchor: null,
      messages: [live('root'), live('desc-1')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: true,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(unpagedUnknown).toEqual({ status: 'ready', targetId: 'desc-2', recovered: false })

    const unpagedKnownDeleted = resolveReplySendTarget({
      anchorMessageId: 'desc-2',
      anchor: null,
      messages: [live('root'), live('desc-1')],
      deletedTargetIds: new Set(['desc-2']),
      isCurrentAnchor: true,
      loading: false,
      hasMore: true,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(unpagedKnownDeleted).toEqual({ status: 'loading', action: 'load_latest' })

    const absentWhenComplete = resolveReplySendTarget({
      anchorMessageId: 'deleted-reply',
      anchor: null,
      messages: [del('root'), live('desc-1')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(absentWhenComplete).toEqual({ status: 'ready', targetId: 'desc-1', recovered: true })
  })

  it('keeps a live cold descendant link sendable when its first chain page fails after URL lookup succeeded', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'desc-2',
      anchor: live('root'),
      messages: [live('root')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: true,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: true,
    })
    expect(res).toEqual({ status: 'ready', targetId: 'desc-2', recovered: false })
  })

  it('gives tombstone anchor precedence over a stale live copy in messages', () => {
    const res = resolveReplySendTarget({
      anchorMessageId: 'r1',
      anchor: del('r1'),
      messages: [live('r1')],
      isCurrentAnchor: true,
      loading: false,
      hasMore: false,
      hasNewer: false,
      hasOlder: false,
      moveInvalidated: false,
      error: false,
    })
    expect(res).toEqual({ status: 'none_live', reason: REPLY_NO_LIVE_MESSAGE_REASON })
  })
})

describe('resolvePostDeleteFocusId', () => {
  it('picks next neighbour, else previous neighbour, else null', () => {
    expect(resolvePostDeleteFocusId(['a', 'b', 'c'], 'b')).toBe('c')
    expect(resolvePostDeleteFocusId(['a', 'b', 'c'], 'c')).toBe('b')
    expect(resolvePostDeleteFocusId(['a'], 'a')).toBeNull()
  })
})
