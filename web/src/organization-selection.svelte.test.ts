import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AuthDeps } from './auth.svelte'
import { createMembers } from './members'
import { membersAdapter } from './members.svelte'
import type { lookupAuthors, listMembers, MemberList, Result } from './api'
import { channel, mount, ok, record, sentBy, settle } from './adapter-test-helpers.svelte'
import { deferred, identity, member, openChannelA, signInAs, stack } from './auth-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('Organization switch cancels a throttled send and returning never revives its timer', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const old = await openChannelA(s)
  void s.auth.session!.sync.channel('A').send('throttled')
  await settle()
  old.sends[0].resolve({ ok: false, kind: 'http', status: 429, retryAfterMs: 3000 })
  await settle()
  expect(s.auth.session!.sync.channel('A').timeline.pending[0].status).toBe('throttled')
  await s.auth.selectOrganization('other')
  await openChannelA(s)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(old.sends).toHaveLength(1)
  expect(old.socket.closed).toBe(true)
  await s.auth.selectOrganization('o')
  await openChannelA(s)
  await vi.advanceTimersByTimeAsync(10_000)
  expect(s.auth.session!.sync.channel('A').timeline.pending).toEqual([])
  expect(old.sends).toHaveLength(1)
  expect(s.nets.at(-1)!.sends).toHaveLength(0)
  await s.auth.signOut()
  expect(vi.getTimerCount()).toBe(0)
})

describe('Organization selection fences data within one Account Session', () => {
  it('late Messages, send ACKs and Channel REST responses cannot change the selected Organization', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('old Organization')
    const oldList = s.auth.session!.channels.load()
    await settle()
    await s.auth.selectOrganization('other')
    const second = s.nets[1]
    second.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('B')] }))
    await settle()
    first.sends[0].resolve(ok(sentBy('m1', 101, 'm1-c1', 'old Organization')))
    first.socket.onEvent({ type: 'message', kind: 'create', seq: (record(102)).created_seq, message: record(102) })
    first.lists[1].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('old-only')] }))
    await oldList
    await settle()
    expect(first.socket.closed).toBe(true)
    expect(s.auth.selectedOrganizationId).toBe('other')
    expect(s.auth.session!.channels.state.channels.map(c => c.id)).toEqual(['B'])
    expect(s.auth.session!.sync.channel('A').timeline).toMatchObject({ messages: [], pending: [] })
    expect(s.auth.view.screen).toBe('app')
  })

  it('a late send 401 after a switch still signs out the same Account Session', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('old request')
    await settle()
    await s.auth.selectOrganization('other')
    first.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view).toMatchObject({ screen: 'signin', notice: expect.any(String) })
    expect(s.auth.session).toBeNull()
    expect(s.nets[1].socket.closed).toBe(true)
  })

  it('a late Channel REST 401 after a switch still signs out the same Account Session', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = s.nets[0]
    await s.auth.selectOrganization('other')
    first.lists[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe('signin')
  })

  it('a late 401 from a replaced Account Session is ignored', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    void s.auth.session!.sync.channel('A').send('old account')
    await settle()
    await signInAs(s, 'm2')
    first.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    first.lists[0].resolve({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe('app')
    expect(s.nets[1].socket.closed).toBe(false)
  })

  async function oldMemberResponse(source: 'author lookup' | 'Member list', replacement: 'Organization selection' | 'Account') {
    const finishes: ((result: Result<never>) => void)[] = []
    const lookup = vi.fn<typeof lookupAuthors>(() => new Promise(resolve => { finishes.push(resolve) }))
    const list = vi.fn<typeof listMembers>(async () => ok({ members: [] }))
    const s = stack({
      openMembers: (id, ended, unavailable) => membersAdapter(createMembers(id, ended, unavailable, {
        listMembers: list, lookupAuthors: lookup,
        changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
      })),
    })
    await signInAs(s, 'm1')
    const old = s.auth.members!
    if (source === 'author lookup') {
      old.authors.watch(['a']); await settle()
      old.authors.watch(['b']); await settle()
    } else {
      list.mockImplementationOnce(() => new Promise(resolve => { finishes.push(resolve) }))
        .mockImplementationOnce(() => new Promise(resolve => { finishes.push(resolve) }))
      void old.load(); void old.load()
    }
    expect(finishes).toHaveLength(2)
    if (replacement === 'Account') await signInAs(s, 'm2')
    else await s.auth.selectOrganization('o') // Re-selecting the same Organization still replaces its lifetime.
    const current = s.auth.session!, members = s.auth.members!
    finishes[0]({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    await settle()
    expect(s.auth.view.screen).toBe('app')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.auth.session).toBe(current)
    await members.load()
    members.authors.watch(['fresh']); await settle()
    expect(list).toHaveBeenLastCalledWith('o')
    expect(lookup).toHaveBeenLastCalledWith('o', { ids: ['fresh'] })
    finishes[1]({ ok: false, kind: 'http', status: 401 })
    await settle()
    expect(s.auth.view.screen).toBe(replacement === 'Account' ? 'app' : 'signin')
    if (replacement === 'Account') expect(s.auth.session).toBe(current)
  }

  it('fences old author lookup 404s after Organization re-selection while late 401 ends the same Account Session', () => oldMemberResponse('author lookup', 'Organization selection'))
  it('fences old Member-list 404s after Organization re-selection while late 401 ends the same Account Session', () => oldMemberResponse('Member list', 'Organization selection'))
  it('fences old author lookup 404s and 401s after Account replacement', () => oldMemberResponse('author lookup', 'Account'))
  it('fences old Member-list 404s and 401s after Account replacement', () => oldMemberResponse('Member list', 'Account'))

  it('Membership loss is terminal only for its Organization and switching to another remains possible', async () => {
    const s = stack()
    await signInAs(s, 'm1')
    const first = await openChannelA(s)
    first.socket.onClose(4003)
    await settle()
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.auth.view.screen).toBe('app')
    await s.auth.selectOrganization('other')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.nets).toHaveLength(2)
    vi.mocked(s.deps.getOrganization).mockResolvedValueOnce({ ok: false, kind: 'http', status: 404, error: 'organization_unavailable' })
    await s.auth.selectOrganization('o')
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.nets).toHaveLength(2)
    const calls = vi.mocked(s.deps.getOrganization).mock.calls.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(s.deps.getOrganization).toHaveBeenCalledTimes(calls)
    // Re-invited Membership is checked only after explicit user action; start fresh sync state.
    await s.auth.selectOrganization('o')
    expect(s.auth.organizationStatus).toBe('ready')
    expect(s.nets).toHaveLength(3)
    expect(s.auth.session!.sync.channel('A').timeline.messages).toEqual([])
  })
})

it('a late Organization identity response is fenced after switching, but its same-Account 401 remains authoritative', async () => {
  let resolve!: (result: Awaited<ReturnType<AuthDeps['getOrganization']>>) => void
  const s = stack({ getOrganization: vi.fn(async (id: string): ReturnType<AuthDeps['getOrganization']> => id === 'held'
    ? new Promise(r => { resolve = r }) : ok(member('m1'))) })
  await signInAs(s, 'm1')
  const old = s.auth.selectOrganization('held')
  await s.auth.selectOrganization('other')
  resolve(ok({ ...member('old'), organization: { ...member('old').organization, organization_id: 'held', name: 'Old' } }))
  await old
  expect(s.auth.selectedOrganizationId).toBe('other')
  expect(s.auth.organization!.member.id).toBe('m1')
  expect(s.nets).toHaveLength(2)

  const unauthorized = s.auth.selectOrganization('held')
  await s.auth.selectOrganization('other')
  resolve({ ok: false, kind: 'http', status: 401 })
  await unauthorized
  expect(s.auth.view.screen).toBe('signin')
  expect(s.auth.session).toBeNull()
})

it('Account Session drafts survive Organization re-selection and A to B to A with the same Channel id', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  await openChannelA(s)
  s.auth.session!.sync.channel('A').setDraft('組織Aの下書き')
  await s.auth.selectOrganization('other')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('')
  s.auth.session!.sync.channel('A').setDraft('組織Bの下書き')
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('組織Aの下書き')
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('組織Aの下書き')
  await s.auth.selectOrganization('other')
  expect(s.auth.session!.sync.channel('A').composer.draft).toBe('組織Bの下書き')
  await s.auth.signOut()
})

it('sign-out, expiry, 401 and Account replacement drop every Organization draft', async () => {
  for (const end of ['sign-out', 'expiry', '401', 'Account replacement'] as const) {
    const s = stack()
    await signInAs(s, 'm1')
    await openChannelA(s)
    s.auth.session!.sync.channel('A').setDraft('組織Aの下書き')
    await s.auth.selectOrganization('other')
    const net = await openChannelA(s)
    const a = s.auth.session!.sync.channel('A')
    a.setDraft('組織Bの下書き')
    expect(s.auth.hasUnsavedChanges()).toBe(true)
    if (end === 'sign-out') await s.auth.signOut()
    else if (end === 'expiry') net.socket.onClose(4001)
    else if (end === '401') {
      void a.send('401になる送信')
      await settle()
      net.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
    } else await signInAs(s, 'm2')
    await settle()
    // Check before signing in again: that must not mask a failure to clear on Session end.
    expect(s.auth.hasUnsavedChanges(), end).toBe(false)
    if (end !== 'Account replacement') await signInAs(s, 'm1')
    expect(s.auth.session!.sync.channel('A').composer.draft, end).toBe('')
    await s.auth.selectOrganization('other')
    expect(s.auth.session!.sync.channel('A').composer.draft, end).toBe('')
    await s.auth.signOut()
  }
})

it.each(['sign-out', '4001', '401', 'Account change'] as const)(
  'late send completions and old draft intents cannot repopulate drafts after %s', async end => {
    for (const outcome of ['refusal', 'ACK'] as const) {
      const s = stack()
      await signInAs(s, 'm1')
      const net = await openChannelA(s)
      const old = s.auth.session!.sync.channel('A')
      old.setDraft('送信する本文')
      const pending = old.submit()
      const send = net.sends[0]
      expect(old.timeline.pending).toHaveLength(1)
      if (end === 'sign-out') await s.auth.signOut()
      else if (end === '4001') net.socket.onClose(4001)
      else if (end === '401') {
        void old.send('別の送信')
        net.sends[1].resolve({ ok: false, kind: 'http', status: 401 })
      } else await signInAs(s, 'm2')
      await settle()
      expect(s.auth.hasUnsavedChanges()).toBe(false)
      send.resolve(outcome === 'refusal' ? { ok: false, kind: 'http', status: 400 }
        : ok(sentBy('m1', 101, send.body.client_message_id, send.body.body)))
      await pending
      await settle()
      expect(s.stores[0].hasDrafts()).toBe(false)
      expect(s.auth.hasUnsavedChanges()).toBe(false)
      if (end !== 'Account change') await signInAs(s, 'm1')
      const current = s.auth.session!.sync.channel('A')
      expect(current.composer.draft).toBe('')
      // Retained old adapters must not restore, insert or erase the new Session's drafts.
      expect(old.restore(send.body.client_message_id)).toBe(false)
      old.setDraft('古いセッションの下書き')
      expect(s.auth.hasUnsavedChanges()).toBe(false)
      current.setDraft('新しいセッションの下書き')
      old.setDraft('')
      expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe('新しいセッションの下書き')
      await s.auth.selectOrganization('o')
      expect(s.auth.session!.sync.channel('A').composer.draft).toBe('新しいセッションの下書き')
      await s.auth.signOut()
    }
  },
)

it('a late refusal after an Organization switch restores only its unedited draft and leaves the selected Organization alone', async () => {
  for (const edit of ['untouched', 'typed then cleared', 'new text', 'reopened then cleared', 'settled', 'Channel access lost'] as const) {
    const s = stack()
    await signInAs(s, 'm1')
    const net = await openChannelA(s)
    const a = s.auth.session!.sync.channel('A')
    a.setDraft('送信する本文')
    const pending = a.submit()
    const send = net.sends[0]
    if (edit === 'typed then cleared' || edit === 'new text') a.setDraft('編集中の下書き')
    if (edit === 'typed then cleared') a.setDraft('')
    if (edit === 'settled') {
      net.event({ type: 'message', kind: 'create', seq: (sentBy('m1', 101, send.body.client_message_id, send.body.body)).created_seq, message: sentBy('m1', 101, send.body.client_message_id, send.body.body) })
      await settle()
      expect(a.timeline.pending).toHaveLength(0)
    }
    if (edit === 'Channel access lost') {
      net.event({ type: 'channel_access_lost', channel_id: 'A' })
      await settle()
      expect(a.timeline.status).toBe('unavailable')
    }
    await s.auth.selectOrganization('other')
    const b = s.auth.session!.sync.channel('A')
    b.setDraft('組織Bの下書き')
    if (edit === 'reopened then cleared') {
      await s.auth.selectOrganization('o')
      const reopened = s.auth.session!.sync.channel('A')
      reopened.setDraft('新しく編集した下書き')
      reopened.setDraft('')
      await s.auth.selectOrganization('other')
    }
    send.resolve({ ok: false, kind: 'http', status: 400 })
    await pending
    await settle()
    const expected = edit === 'untouched' ? '送信する本文' : edit === 'new text' ? '編集中の下書き' : ''
    expect(s.stores[0].get({ organizationId: 'o', channelId: 'A' }), edit).toBe(expected)
    expect(s.stores.at(-1)!.get({ organizationId: 'other', channelId: 'A' }), edit).toBe('組織Bの下書き')
    expect(s.auth.session!.sync.channel('A').composer.draft, edit).toBe('組織Bの下書き')
    await s.auth.selectOrganization('o')
    expect(s.auth.session!.sync.channel('A').composer.draft, edit).toBe(expected)
    expect(s.auth.hasUnsavedChanges()).toBe(true)
    await s.auth.signOut()
  }
})

/** Return before the old send answers, with an observed Composer and a cached Channel extra. */
async function returnWithPendingSend(timedOut = false, target: 'channel' | 'new topic' | 'topic' = 'channel') {
  const s = stack()
  await signInAs(s, 'm1')
  const first = await openChannelA(s)
  const old = s.auth.session!.sync.channel('A')
  const oldComposer = target === 'topic' ? old.topic('T') : old
  oldComposer.setDraft('送信する本文')
  if (target === 'new topic') old.setTopicDraft('仕様相談')
  const pending = target === 'topic' ? old.topic('T').submit('仕様相談') : old.submit()
  if (timedOut) {
    await vi.advanceTimersByTimeAsync(30_000)
    expect(old.timeline.pending).toMatchObject([{ status: 'failed', retryable: true }])
  }
  await s.auth.selectOrganization('other')
  await openChannelA(s)
  s.auth.session!.sync.channel('A').setDraft('組織Bの下書き')
  await s.auth.selectOrganization('o')
  const returned = await openChannelA(s, true)
  const current = s.auth.session!.sync.channel('A')
  // Topic bootstrap exposes only W to sync. Load an unfiltered window with older history
  // before exercising sync's older-page error (projection paging has separate state).
  await current.loadLatest()
  // Keep a non-draft extra cached: a store-only write must update it and notify the adapter.
  returned.pages.A = { ok: false, kind: 'network' }
  await current.loadOlder()
  await settle()
  const composer = await mount(() => target === 'topic'
    ? { ...current.timeline, ...current.composer, ...current.topic('T').composer }
    : { ...current.timeline, ...current.composer })
  expect(composer.last).toMatchObject({ draft: '', olderError: true, pending: [] })
  // Closing cancels the old wait; cancellation alone never restores text.
  expect(await pending).toBe(true)
  return { s, send: first.sends[0], current, composer }
}

it('A to B to A shows a late 409 restore in the current Composer without user action', async () => {
  const { s, send, composer } = await returnWithPendingSend()
  send.resolve({ ok: false, kind: 'http', status: 409 })
  await settle()
  expect(composer.last).toMatchObject({ draft: '送信する本文', olderError: true, pending: [] })
  expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe('送信する本文')
  expect(s.stores.at(-1)!.get({ organizationId: 'other', channelId: 'A' })).toBe('組織Bの下書き')
  await composer.unmount()
  await s.auth.signOut()
})

it.each(['new text', 'typed then cleared'] as const)(
  'A to B to A preserves current Composer edits after a late 409: %s', async edit => {
    const { s, send, current, composer } = await returnWithPendingSend()
    current.setDraft('新しく編集した下書き')
    if (edit === 'typed then cleared') current.setDraft('')
    await settle()
    const expected = edit === 'new text' ? '新しく編集した下書き' : ''
    expect(composer.last.draft).toBe(expected)
    send.resolve({ ok: false, kind: 'http', status: 409 })
    await settle()
    expect(composer.last.draft).toBe(expected)
    expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe(expected)
    await composer.unmount()
    await s.auth.signOut()
  },
)

it.each(['ACK', 'network', 'timeout', '503'] as const)(
  'A to B to A never restores an ACK or unknown outcome in the current Composer: %s', async outcome => {
    const { s, send, composer } = await returnWithPendingSend(outcome === 'timeout')
    send.resolve(outcome === 'ACK' ? ok(sentBy('m1', 101, send.body.client_message_id, send.body.body))
      : outcome === 'network' || outcome === '503' ? { ok: false, kind: 'network' }
        : { ok: false, kind: 'http', status: 409 })
    await settle()
    expect(composer.last).toMatchObject({ draft: '', pending: [] })
    expect(s.stores.at(-1)!.get({ organizationId: 'o', channelId: 'A' })).toBe('')
    await composer.unmount()
    await s.auth.signOut()
  },
)

it.each(['new topic', 'topic'] as const)(
  'A to B to A restores a late refusal into the current %s Composer with its Topic intent', async target => {
    const { s, send, current, composer } = await returnWithPendingSend(false, target)
    if (target === 'topic') current.setDraft('チャンネルに残す下書き')
    send.resolve({ ok: false, kind: 'http', status: 409 })
    await settle()
    expect(composer.last).toMatchObject({ draft: '送信する本文', olderError: true, pending: [] })
    expect(composer.last.topicDraft).toBe(target === 'new topic' ? '仕様相談' : '')
    expect(current.composer.draft).toBe(target === 'topic' ? 'チャンネルに残す下書き' : '送信する本文')
    expect(current.topic('other-topic').composer.draft).toBe('')
    expect(s.stores.at(-1)!.get({ organizationId: 'other', channelId: 'A' })).toBe('組織Bの下書き')
    await composer.unmount()
    // Restored text and Topic intent must survive another controller lifetime.
    await s.auth.selectOrganization('other')
    await s.auth.selectOrganization('o')
    const reopened = s.auth.session!.sync.channel('A')
    expect(target === 'topic' ? reopened.topic('T').composer.draft : reopened.composer.draft).toBe('送信する本文')
    expect(reopened.composer.topicDraft).toBe(target === 'new topic' ? '仕様相談' : '')
    await s.auth.signOut()
  },
)

it.each(['new topic', 'topic'] as const)(
  'A to B to A protects edits to the current %s draft from an old refusal', async target => {
    for (const clear of [false, true]) {
      const { s, send, current, composer } = await returnWithPendingSend(false, target)
      if (target === 'topic') {
        current.topic('T').setDraft('新しい本文')
        if (clear) current.topic('T').setDraft('')
      } else {
        // Editing only the Topic name must advance the shared draft revision too.
        current.setTopicDraft('新しいトピック')
        if (clear) current.setTopicDraft('')
      }
      await settle()
      send.resolve({ ok: false, kind: 'http', status: 409 })
      await settle()
      expect(composer.last.draft).toBe(target === 'topic' && !clear ? '新しい本文' : '')
      expect(composer.last.topicDraft).toBe(target === 'new topic' && !clear ? '新しいトピック' : '')
      await composer.unmount()
      await s.auth.signOut()
    }
  },
)

it.each(['new topic', 'topic'] as const)(
  'A to B to A never restores an ACK or unknown send into the %s Composer', async target => {
    for (const outcome of ['ACK', 'network', 'timeout', '503'] as const) {
      const { s, send, composer } = await returnWithPendingSend(outcome === 'timeout', target)
      send.resolve(outcome === 'ACK' ? ok({ ...sentBy('m1', 101, send.body.client_message_id, send.body.body), topic_id: 'T' })
        : outcome === 'network' || outcome === '503' ? { ok: false, kind: 'network' }
          : { ok: false, kind: 'http', status: 409 })
      await settle()
      expect(composer.last).toMatchObject({ draft: '', topicDraft: '', pending: [] })
      await composer.unmount()
      await s.auth.signOut()
    }
  },
)

it('Topic drafts and Channel topicDraft survive Organization switches, including a Topic name without a body', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const old = s.auth.session!.sync.channel('A')
  old.setTopicDraft('仕様相談')
  await s.auth.selectOrganization('other')
  // A Topic name alone is still an unsaved draft, outside the old controller.
  expect(s.auth.hasUnsavedChanges()).toBe(true)
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer).toMatchObject({ draft: '', topicDraft: '仕様相談' })
  s.auth.session!.sync.channel('A').topic('T').setDraft('トピックの下書き')
  await s.auth.selectOrganization('other')
  expect(s.auth.hasUnsavedChanges()).toBe(true)
  const other = s.auth.session!.sync.channel('A')
  expect(other.composer.topicDraft).toBe('')
  expect(other.topic('T').composer.draft).toBe('')
  other.setTopicDraft('組織Bのトピック')
  other.topic('T').setDraft('組織Bの下書き')
  await s.auth.selectOrganization('o')
  expect(s.auth.session!.sync.channel('A').composer).toMatchObject({ draft: '', topicDraft: '仕様相談' })
  expect(s.auth.session!.sync.channel('A').topic('T').composer.draft).toBe('トピックの下書き')
  await s.auth.signOut()
})

it.each(['new topic', 'topic'] as const)(
  'settlement, Channel access loss and Account Session end fence late %s draft restores', async target => {
    for (const end of ['settled', 'Channel access lost', 'sign-out', '4001', '401', 'Account change'] as const) {
      const s = stack()
      await signInAs(s, 'm1')
      const net = await openChannelA(s)
      const old = s.auth.session!.sync.channel('A')
      const oldComposer = target === 'topic' ? old.topic('T') : old
      oldComposer.setDraft('送信する本文')
      if (target === 'new topic') old.setTopicDraft('仕様相談')
      const pending = target === 'topic' ? old.topic('T').submit('仕様相談') : old.submit()
      const send = net.sends[0]
      if (end === 'settled') {
        net.event({ type: 'message', kind: 'create', seq: ({ ...sentBy('m1', 101, send.body.client_message_id, send.body.body), topic_id: 'T' }).created_seq, message: { ...sentBy('m1', 101, send.body.client_message_id, send.body.body), topic_id: 'T' } })
        await settle()
        expect(old.timeline.pending).toEqual([])
      } else if (end === 'Channel access lost') {
        net.event({ type: 'channel_access_lost', channel_id: 'A' })
        await settle()
        expect(old.timeline.status).toBe('unavailable')
      }
      await s.auth.selectOrganization('other')
      if (end === 'sign-out') await s.auth.signOut()
      else if (end === '4001') s.nets.at(-1)!.socket.onClose(4001)
      else if (end === '401') {
        void s.auth.session!.sync.channel('A').send('401になる送信')
        s.nets.at(-1)!.sends[0].resolve({ ok: false, kind: 'http', status: 401 })
      } else if (end === 'Account change') await signInAs(s, 'm2')
      await settle()
      send.resolve({ ok: false, kind: 'http', status: 409 })
      expect(await pending).toBe(true)
      await settle()
      expect(s.stores.at(-1)!.hasDrafts(), end).toBe(false)
      if (end === 'sign-out' || end === '4001' || end === '401') await signInAs(s, 'm1')
      await s.auth.selectOrganization('o')
      const current = s.auth.session!.sync.channel('A')
      expect(current.timeline, end).toMatchObject({ pending: [] })
      expect(current.composer, end).toMatchObject({ draft: '', topicDraft: '' })
      expect(current.topic('T').composer.draft, end).toBe('')
      // Old adapters may not insert or erase the current Account Session's Topic intent.
      if (end !== 'settled' && end !== 'Channel access lost') {
        current.setTopicDraft('新しいトピック')
        current.topic('T').setDraft('新しい本文')
        old.setTopicDraft('古いトピック')
        oldComposer.setDraft('古い本文')
        await s.auth.selectOrganization('other')
        await s.auth.selectOrganization('o')
        expect(s.auth.session!.sync.channel('A').composer.topicDraft, end).toBe('新しいトピック')
        expect(s.auth.session!.sync.channel('A').topic('T').composer.draft, end).toBe('新しい本文')
      }
      await s.auth.signOut()
    }
  },
)

it('checks a direct-link Organization through the API even when it is absent from the Account membership list', async () => {
  vi.stubGlobal('window', { location: { href: '/o/unknown/c/channel' } })
  try {
    const s = stack({
      restore: vi.fn(async () => ({ screen: 'app' as const, identity: { ...identity('m1'), organizations: [] } })),
      getOrganization: vi.fn(async () => ({ ok: false as const, kind: 'http' as const, status: 404, error: 'organization_unavailable' })),
    })
    await s.auth.load()
    expect(s.deps.getOrganization).toHaveBeenCalledWith('unknown')
    expect(s.auth.organizationStatus).toBe('unavailable')
    expect(s.auth.session).toBeNull()
  } finally { vi.unstubAllGlobals() }
})

it('C10 Organization re-selection restores Topic state and its retained draft', async () => {
  const s = stack()
  await signInAs(s, 'm1')
  const net = await openChannelA(s)
  const original = s.auth.session!
  const topicMessage = { ...record(101), topic_id: 'T' }
  net.event({ type: 'message', kind: 'create', seq: (topicMessage).created_seq, message: topicMessage })
  net.topicMessages['A:T'] = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([topicMessage]).at(-1)?.created_seq ?? 0, observed_seq: ([topicMessage]).at(-1)?.created_seq ?? 0,  messages: [topicMessage], has_more: false })
  await original.topics('A').loadTopic('T')
  original.sync.channel('A').topic('T').setDraft('Topic draft survives C10')
  net.socket.onClose(4003); await settle()
  expect(s.auth.organizationStatus).toBe('unavailable')
  expect(original.topics('A').state.unavailable).toBe(true)
  expect(await original.sync.channel('A').topic('T').submit('Topic T')).toBe(false)
  await s.auth.selectOrganization('o')
  const recoveredNet = s.nets.at(-1)!
  const olderTopicMessage = { ...record(99), topic_id: 'T' }
  recoveredNet.topicMessages['A:T'] = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([olderTopicMessage, topicMessage]).at(-1)?.created_seq ?? 0, observed_seq: ([olderTopicMessage, topicMessage]).at(-1)?.created_seq ?? 0,  messages: [olderTopicMessage, topicMessage], has_more: false })
  recoveredNet.pages.A = ok({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100), topicMessage]).at(-1)?.created_seq ?? 0, observed_seq: ([record(100), topicMessage]).at(-1)?.created_seq ?? 0,  messages: [record(100), topicMessage], has_more: false })
  recoveredNet.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
  await settle(); recoveredNet.subscribed('A', 101); await settle()
  const recovered = s.auth.session!
  await recovered.topics('A').loadTopic('T')
  expect(recovered).not.toBe(original)
  expect(s.auth.organizationStatus).toBe('ready')
  expect(recovered.topics('A').state.unavailable).toBe(false)
  expect(recovered.topics('A').state.topic('T').messages).toEqual([olderTopicMessage, topicMessage])
  expect(recovered.topics('A').state.topic('T')).toMatchObject({ initialized: true, loading: false, hasMore: false })
  expect(recovered.topics('A').state.lines.map(l => l.kind === 'message' ? l.message.created_seq : [l.topicId, l.position])).toEqual([100, ['T', 101]])
  expect(recovered.sync.channel('A').topic('T').composer.draft).toBe('Topic draft survives C10')
  recovered.close()
})


it('Guest Organization selection and reconnect reload Members and stop old selection refreshes', async () => {
  const list = vi.fn<typeof listMembers>(async () => ok({ members: [{ id: 'guest', name: 'ゲスト', role: 'guest' }] }))
  const s = stack({
    getOrganization: async () => ok({ ...member('guest'), member: { id: 'guest', name: 'ゲスト', role: 'guest' } }),
    openMembers: (org, ended, unavailable) => membersAdapter(createMembers(org, ended, unavailable, {
      listMembers: list, lookupAuthors: vi.fn(), changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
    })),
  })
  await signInAs(s, 'guest')
  expect(list).toHaveBeenCalledTimes(0)
  const old = s.nets[0]
  old.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] })); await settle()
  expect(list).toHaveBeenCalledTimes(0)
  s.auth.members!.activate(); await settle()
  expect(list).toHaveBeenCalledTimes(1)
  old.subscribed('A', 0); await settle()
  old.socket.onClose(1011); await settle()
  await vi.advanceTimersByTimeAsync(1_000)
  old.socket.onReady(); await settle()
  expect(list).toHaveBeenCalledTimes(2)
  await s.auth.selectOrganization('o'); await settle()
  expect(list).toHaveBeenCalledTimes(2)
  s.auth.members!.activate(); await settle()
  expect(list).toHaveBeenCalledTimes(3)
  old.event({ type: 'channel_access_lost', channel_id: 'A' }); await settle()
  expect(list).toHaveBeenCalledTimes(3)
  await s.auth.signOut()
})

it('channel_access_lost alone withholds a Guest directory and fences its in-flight response', async () => {
  const self = { id: 'guest', name: 'ゲスト', role: 'guest' as const }
  const peer = { id: 'peer', name: '佐藤', role: 'member' as const }
  const stale = deferred<Result<MemberList>>()
  const list = vi.fn<typeof listMembers>()
    .mockResolvedValueOnce(ok({ members: [self, peer] }))
    .mockReturnValueOnce(stale.promise)
    .mockResolvedValue(ok({ members: [self] }))
  const s = stack({
    getOrganization: async () => ok({ ...member('guest'), member: self }),
    openMembers: (org, ended, unavailable) => membersAdapter(createMembers(org, ended, unavailable, {
      listMembers: list, changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
    })),
  }, true)
  try {
    await signInAs(s, 'guest')
    const net = s.nets[0]
    net.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
    await settle()
    net.subscribed('A', 0); await settle()
    const directory = s.auth.members!
    expect(list).toHaveBeenCalledTimes(0)
    await directory.load()
    expect(directory.state.members).toEqual([self, peer])
    const pending = directory.load()
    expect(list).toHaveBeenCalledTimes(2)

    net.event({ type: 'channel_access_lost', channel_id: 'A' })
    await settle()
    expect(s.auth.session?.sync.unavailable).toBe(false)
    expect(directory.state.members, 'on observed Channel access loss').toEqual([])
    stale.resolve(ok({ members: [self, peer] }))
    await pending
    expect(directory.state.members, 'after the pre-loss response').toEqual([])
    expect(list).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(200)
    expect(directory.state.members).toEqual([self])
    expect(list).toHaveBeenCalledTimes(3)
  } finally { await s.auth.signOut() }
})

it('defers the Member directory through startup, initial Channel additions, connect edge, activity_ready and invalidations until activation', async () => {
  const self = { id: 'm1', name: '自分', role: 'member' as const }
  const list = vi.fn<typeof listMembers>(async () => ok({ members: [self] }))
  const lookup = vi.fn<typeof lookupAuthors>(async () => ok({ identities: [{ id: 'other', name: '佐藤', deactivated: false }] }))
  const s = stack({
    getOrganization: async () => ok({ ...member('m1'), member: self }),
    openMembers: (org, ended, unavailable, access) => membersAdapter(createMembers(org, ended, unavailable, {
      listMembers: list, lookupAuthors: lookup, changeRole: vi.fn(), deactivateMember: vi.fn(), createInvite: vi.fn(), baseUrl: () => '',
    }, access)),
  }, true)
  try {
    await signInAs(s, 'm1')
    const net = s.nets[0]
    // Connect edge
    net.socket.onReady(); await settle()
    // Initial Channel additions
    net.lists[0].resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', channels: [channel('A')] }))
    await settle()
    net.subscribed('A', 0); await settle()
    // activity_ready and later invalidations before activation
    net.socket.onEvent({ type: 'activity_ready' })
    net.socket.onEvent({ type: 'members_changed' })
    net.socket.onEvent({ type: 'channel_access_gained', channel_id: 'B' })
    net.socket.onEvent({ type: 'channel_access_revoked', channel_id: 'B' })
    await vi.advanceTimersByTimeAsync(1_000)
    await settle()
    expect(list).not.toHaveBeenCalled()

    // Scoped author lookup works independently while the directory is still deferred.
    s.auth.members!.authors.watch(['other'])
    await settle()
    expect(lookup).toHaveBeenCalledExactlyOnceWith('o', { ids: ['other'] })
    expect(list).not.toHaveBeenCalled()

    // Activate once; repeated activate() calls do not re-fetch.
    s.auth.members!.activate()
    s.auth.members!.activate()
    await settle()
    expect(list).toHaveBeenCalledTimes(1)

    // Once active, later invalidations reload the directory normally.
    net.socket.onEvent({ type: 'members_changed' })
    await vi.advanceTimersByTimeAsync(200)
    await settle()
    expect(list).toHaveBeenCalledTimes(2)
  } finally { await s.auth.signOut() }
})
