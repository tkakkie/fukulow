import { beforeEach, expect, it, vi } from 'vitest'
import { ok, record, settle } from './adapter-test-helpers.svelte'
import { getInitialTimeline, type ChannelList, type InitialTimelineResponse, type InitialTimelineSnapshot, type Result } from './api'
import { sessionEndedMessage } from './auth'
import { STARTUP_MARKS } from './channels'
import { body, denied, generation, harness, identity, list, listOnly, member, network, nextOrganization,
  snapshot, watermark } from './staged-startup-test-helpers.svelte'
import { deferred } from './topic-test-helpers'

const fetchSpy = vi.fn<typeof fetch>(async () => Response.json(identity.ok && identity.data))
beforeEach(() => { fetchSpy.mockClear(); vi.stubGlobal('fetch', fetchSpy) })

type Harness = ReturnType<typeof harness>
const forbidden = denied(403, 'forbidden')
const channelDenied = denied(404, 'channel not found')
const orgDenied = denied(404, 'organization_unavailable')
const ended = denied(401, 'invalid credentials')

function namedSnapshot(name: string, seq = watermark, id = 'A', readSeq = seq) {
  const result = snapshot(id, generation, readSeq)
  if (!result.ok || !result.data.timeline) throw new Error('Missing Timeline fixture')
  const timeline: InitialTimelineSnapshot = result.data.timeline
  timeline.page.as_of_seq = seq
  timeline.page.observed_seq = seq
  const message = { ...record(seq, id), sender: name, body: name }
  timeline.page.items = [{ kind: 'message', message }]
  timeline.authors.identities = [{ id: name, name, deactivated: false }]
  return result
}

async function startRace(h: Harness, ids = ['A', 'B']) {
  const fallback = deferred<Result<InitialTimelineResponse>>()
  h.readStartupTimeline.mockReturnValueOnce(h.t.promise).mockReturnValueOnce(fallback.promise)
  h.me.resolve(identity); h.core.resolve(); h.l.resolve(listOnly(ids))
  await vi.advanceTimersByTimeAsync(249)
  expect(h.readStartupTimeline).toHaveBeenCalledOnce()
  expect(h.openSession).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(1)
  expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
  return fallback
}

it.each([null, 'A'])('opens one Stage 1 from the early fallback before the silent original settles on route %s', async route => {
  const h = harness(route)
  try {
    const fallback = await startRace(h)
    const [, query, , signal, observation] = h.readStartupTimeline.mock.calls[1]
    expect(query).toEqual({ channel_id: 'A', history_generation: generation })
    expect(observation?.request).toMatchObject({ endpoint: 'initial-timeline', attempt: 2, reason: 'headers-grace' })
    observation?.onHeaders()
    fallback.resolve(namedSnapshot('Winning T', watermark, 'A', watermark - 1))
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()
    expect(host.textContent).toContain('Winning T')
    expect(h.session.unread.get('A').entry?.boundary).toBe(watermark - 1)
    expect(h.session.sync.get().channels.A.cursor).toBe(watermark)
    expect(h.seedTimelineAuthors).toHaveBeenCalledExactlyOnceWith([{ id: 'Winning T', name: 'Winning T', deactivated: false }])
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline).not.toHaveBeenCalled()
    expect(h.readStartup).toHaveBeenCalledOnce()
    expect(h.openSession).toHaveBeenCalledOnce()
    expect(h.net.sockets).toHaveLength(1)
    expect(signal?.aborted).toBe(false)
    h.ready()
    await vi.advanceTimersByTimeAsync(1_000)
    expect(h.listChannels).toHaveBeenCalledOnce()
    expect(h.net.socket.sent.filter(msg => msg.type === 'subscribe')).toEqual([
      { type: 'subscribe', channel_id: 'A', after_seq: watermark, history_generation: generation },
    ])
    const marks = (name: string) => performance.getEntriesByName(name) as PerformanceMark[]
    expect(marks(STARTUP_MARKS.timelineGraceArmed)).toHaveLength(1)
    for (const name of [STARTUP_MARKS.timelineFallbackStart, STARTUP_MARKS.timelineHeaders, STARTUP_MARKS.timelineFallbackOutcome]) {
      expect(marks(name)).toHaveLength(1)
      expect(marks(name)[0].detail).toMatchObject(observation!.request)
    }
    expect(marks(STARTUP_MARKS.timelineLoserRetired).map(mark => mark.detail)).toEqual([
      expect.objectContaining({ attempt: 1, settled: false }),
    ])
    await vi.advanceTimersByTimeAsync(8_750)
    expect(h.readStartupTimeline.mock.calls[0][3]?.aborted).toBe(true)
    expect(h.openSession).toHaveBeenCalledOnce()
    expect(h.listChannels).toHaveBeenCalledOnce()
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it.each([
  { loser: 'original', seq: watermark + 1 }, { loser: 'original', seq: watermark - 1 },
  { loser: 'fallback', seq: watermark + 1 }, { loser: 'fallback', seq: watermark - 1 },
  { loser: 'tie', seq: watermark + 1 },
])('retires $loser data at W=$seq without seeding authors or changing the cursor budget', async ({ loser, seq }) => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    const winner = loser === 'original' ? fallback : h.t
    const retired = loser === 'original' ? h.t : fallback
    if (loser === 'tie') retired.resolve(namedSnapshot('Retired T', seq))
    winner.resolve(namedSnapshot('Accepted T', watermark, 'A', watermark - 1))
    await h.loading; await settle()
    const host = h.renderWorkspace()
    if (loser !== 'tie') retired.resolve(namedSnapshot('Retired T', seq))
    await settle()
    expect(host.textContent).toContain('Accepted T')
    expect(host.textContent).not.toContain('Retired T')
    expect(h.session.sync.get().channels.A.cursor).toBe(watermark)
    expect(h.session.unread.get('A').entry?.boundary).toBe(watermark - 1)
    expect(h.seedTimelineAuthors).toHaveBeenCalledExactlyOnceWith([{ id: 'Accepted T', name: 'Accepted T', deactivated: false }])
    expect(performance.getEntriesByName(STARTUP_MARKS.timelineLoserRetired).map(mark => (mark as PerformanceMark).detail)).toEqual([
      expect.objectContaining({ attempt: loser === 'original' ? 1 : 2, settled: loser === 'tie' }),
    ])
    expect(h.openSession).toHaveBeenCalledOnce()
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it.each([
  { failure: 'both fail', original: network, retry: network, bootstrap: 1 },
  { failure: 'both silent', original: undefined, retry: undefined, bootstrap: 1 },
  { failure: '503 and original fails', original: network, retry: 503 as const, bootstrap: 1 },
  { failure: '503 and original wins', original: snapshot(), retry: 503 as const, bootstrap: 0 },
  { failure: '409 before claim', original: undefined, retry: denied(409, 'history_generation_changed'), bootstrap: 1 },
])('bounds first-page reads for $failure on both routes', async ({ original, retry, bootstrap }) => {
  for (const route of [null, 'A']) {
    const h = harness(route)
    try {
      const fallback = await startRace(h)
      if (retry === 503) {
        const fetch503 = vi.fn<typeof fetch>(async () => new Response(null, { status: 503, headers: { 'Retry-After': '5' } }))
        fallback.resolve(await getInitialTimeline('o', { channel_id: 'A', history_generation: generation }, fetch503))
        await settle()
        expect(h.openSession).not.toHaveBeenCalled()
      } else if (retry) fallback.resolve(retry)
      if (original) h.t.resolve(original)
      else if (!retry) {
        await vi.advanceTimersByTimeAsync(9_749)
        expect(h.openSession).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(h.readStartupTimeline.mock.calls.every(call => call[3]?.aborted)).toBe(true)
      }
      await h.loading; await settle()
      if (retry && retry !== 503 && !retry.ok && retry.kind === 'http') {
        expect(h.session.sync.get().historyEpoch).toBeGreaterThan(0)
        h.ready()
        await vi.advanceTimersByTimeAsync(500)
      }
      expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
      expect(h.readInitialTimeline).not.toHaveBeenCalled()
      expect(h.loadTimeline).toHaveBeenCalledTimes(bootstrap)
      if (bootstrap) expect(h.loadTimeline.mock.calls[0][3]).toMatchObject({ endpoint: 'timeline', attempt: 3, reason: 'startup-recovery' })
      expect(h.openSession).toHaveBeenCalledOnce()
    } finally { await h.close() }
  }
})

it.each(['null', 'archived', 'DM', 'wrong ID', 'malformed'] as const)('keeps original T eligible after a fallback %s response', async kind => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    const payload = snapshot(kind === 'wrong ID' ? 'B' : 'A')
    if (!payload.ok || !payload.data.timeline) throw new Error('Missing Timeline fixture')
    if (kind === 'null') payload.data.timeline = null
    else if (kind === 'archived') payload.data.timeline.channel.archived = true
    else if (kind === 'DM') payload.data.timeline.channel.kind = 'dm'
    else if (kind === 'malformed') payload.data.timeline.page.items = [null as never]
    fallback.resolve(payload)
    await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    h.t.resolve(snapshot('B'))
    await h.loading; await settle()
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it.each(['B', 'A', null])('retires only the denied root ID before the original settles with %s', async original => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    fallback.resolve(channelDenied)
    await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    h.t.resolve(original ? snapshot(original) : ok({ timeline: null }))
    await h.loading; await settle()
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.session.channels.get().channels.map(row => row.id)).toEqual(['B'])
    expect(h.session.sync.get().channels.A).toBeUndefined()
    expect(h.renderWorkspace().textContent).not.toContain('このチャンネルは利用できません')
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline.mock.calls.map(([id]) => id)).toEqual(original === 'B' ? [] : ['B'])
  } finally { await h.close() }
})

it.each(['before claim', 'same turn', 'after original claim', 'after fallback claim'])('keeps C9 for explicit routes on a scoped denial %s', async phase => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    if (phase.startsWith('after')) {
      const winner = phase === 'after original claim' ? h.t : fallback
      winner.resolve(namedSnapshot('Previously authorized'))
      await h.loading; await settle()
      expect(h.renderWorkspace().textContent).toContain('Previously authorized')
    }
    if (phase === 'same turn') h.t.resolve(namedSnapshot('Previously authorized'))
    const loser = phase === 'after fallback claim' ? h.t : fallback
    loser.resolve(channelDenied)
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()
    expect(h.session.sync.get().channels.A?.state).toBe('unavailable')
    expect(h.session.topics.get('A').lines).toEqual([])
    expect(host.textContent).toContain('このチャンネルは利用できません')
    expect(host.textContent).not.toContain('Previously authorized')
    expect(host.textContent).not.toContain('再試行')
    expect(h.seedTimelineAuthors).toHaveBeenCalledTimes(phase.startsWith('after') ? 1 : 0)
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it.each([
  { response: ended, when: 'before' }, { response: ended, when: 'after' },
  { response: forbidden, when: 'before' }, { response: forbidden, when: 'after' },
  { response: orgDenied, when: 'before' }, { response: orgDenied, when: 'after' },
])('honors fallback $response.status $when Stage 1 without retrying', async ({ response, when }) => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    if (when === 'after') {
      h.t.resolve(snapshot())
      await h.loading; await settle()
    }
    fallback.resolve(response)
    await h.loading; await settle()
    expect(h.openSession).toHaveBeenCalledTimes(when === 'after' ? 1 : 0)
    if (response.status === 401) {
      expect(h.auth.view).toEqual({ screen: 'signin', notice: sessionEndedMessage })
      expect(h.auth.session).toBeNull()
    } else {
      expect(h.auth.organizationStatus).toBe('unavailable')
      expect(h.auth.view.screen).toBe('app')
      if (when === 'after') expect(h.session.sync.get().organization).toBe('unavailable')
      else expect(h.auth.session).toBeNull()
    }
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it.each([200, 401])('aborts fallback transport and fences late %s after Account replacement', async status => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    h.signIn.mockResolvedValueOnce(ok({ expires_in: 60, session_tag: 'new-session', identity: { account: { id: 'new-account', email: 'new@example.com' },
      organizations: [{ ...nextOrganization, role: member.role }] } }))
    h.getOrganization.mockResolvedValueOnce(ok({ member, organization: nextOrganization }))
    h.readStartup.mockResolvedValueOnce(listOnly(['B']))
    h.readStartupTimeline.mockResolvedValueOnce(snapshot('B'))
    expect(await h.auth.submitSignIn('new@example.com', 'test-password')).toBe(true)
    expect(h.readStartupTimeline.mock.calls[1][3]?.aborted).toBe(true)
    fallback.resolve(status === 401 ? ended : namedSnapshot('Retired Account'))
    await settle()
    expect(h.auth.selectedOrganizationId).toBe(nextOrganization.organization_id)
    expect(h.auth.view.screen).toBe('app')
    expect(h.openSession).toHaveBeenCalledOnce()
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.seedTimelineAuthors).not.toHaveBeenCalled()
    expect(h.renderWorkspace().textContent).not.toContain('Retired Account')
  } finally { await h.close() }
})

it.each([401, 403, 404])('fences fallback %s on Organization switch while preserving same-Account 401', async status => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    h.getOrganization.mockResolvedValueOnce(ok({ member, organization: nextOrganization }))
    h.readStartup.mockResolvedValueOnce(listOnly(['B']))
    h.readStartupTimeline.mockResolvedValueOnce(snapshot('B'))
    await h.auth.selectOrganization(nextOrganization.organization_id)
    expect(h.readStartupTimeline.mock.calls[1][3]?.aborted).toBe(false)
    fallback.resolve(status === 401 ? ended : status === 403 ? forbidden : orgDenied)
    await settle()
    expect(h.auth.view.screen).toBe(status === 401 ? 'signin' : 'app')
    if (status !== 401) expect(h.auth.organizationStatus).toBe('ready')
  } finally { await h.close() }
})

it('waits for Membership and core before arming the Timeline grace', async () => {
  const h = harness()
  try {
    h.l.resolve(listOnly(['A']))
    await vi.advanceTimersByTimeAsync(500)
    h.me.resolve(denied(404, 'organization_unavailable'))
    h.core.resolve()
    h.t.resolve(namedSnapshot('Denied Organization'))
    await h.loading; await settle()
    expect(h.openSession).not.toHaveBeenCalled()
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    expect(h.seedTimelineAuthors).not.toHaveBeenCalled()
    expect(performance.getEntriesByName(STARTUP_MARKS.timelineGraceArmed)).toHaveLength(0)
  } finally { await h.close() }

  const pending = harness()
  try {
    pending.l.resolve(listOnly(['A'])); pending.me.resolve(identity)
    await vi.advanceTimersByTimeAsync(500)
    expect(pending.readStartupTimeline).toHaveBeenCalledOnce()
    pending.core.resolve()
    await vi.advanceTimersByTimeAsync(250)
    expect(pending.readStartupTimeline).toHaveBeenCalledTimes(2)
  } finally { await pending.close() }
})

it('withdraws a rooted default on an unordered same-Channel 404 after URL initialization', async () => {
  const h = harness()
  const fresh = deferred<Result<ChannelList>>()
  h.listChannels.mockReturnValue(fresh.promise)
  try {
    const fallback = await startRace(h)
    h.t.resolve(namedSnapshot('Previously authorized'))
    await h.loading; await settle()
    const host = h.renderWorkspace()
    await settle()
    expect(h.navigation.get().target?.channelId).toBe('A')
    fallback.resolve(channelDenied)
    await settle()
    expect(h.navigation.get().target?.channelId).toBe('B')
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.session.topics.get('A').lines).toEqual([])
    expect(host.textContent).not.toContain('Previously authorized')
    expect(host.textContent).not.toContain('このチャンネルは利用できません')
    expect(h.loadTimeline.mock.calls.map(([id]) => id)).toEqual(['B'])
  } finally { await h.close() }
})

it.each([
  { route: 'explicit', hint: 'A', action: 'navigate away', next: 'B' },
  { route: 'explicit', hint: 'A', action: 'reselect', next: 'A' },
  { route: 'root', hint: null, action: 'navigate away', next: 'B' },
  { route: 'root', hint: null, action: 'reselect', next: 'B' },
])('withdraws the denied startup Channel on $route after $action', async ({ hint, action, next }) => {
  const h = harness(hint)
  try {
    const fallback = await startRace(h)
    h.t.resolve(namedSnapshot('Previously authorized'))
    await h.loading; await settle()
    const host = h.renderWorkspace()
    expect(host.textContent).toContain('Previously authorized')
    if (action === 'navigate away') {
      h.navigation.navigate({ type: 'channel', organizationId: 'o', channelId: 'B' })
    } else h.session.channels.select('A')
    await settle()
    expect(h.session.channels.get().selectedId).toBe(action === 'navigate away' ? 'B' : 'A')
    if (action === 'reselect') expect(h.session.topics.get('A').lines).not.toEqual([])

    fallback.resolve(channelDenied)
    await settle()
    expect(h.session.sync.get().channels.A.state).toBe('unavailable')
    expect(h.session.topics.get('A').lines).toEqual([])
    expect(h.session.channels.get().channels.map(row => row.id)).toEqual(['B'])
    expect(h.session.channels.get().selectedId).toBe(next)
    expect(h.navigation.get().target?.channelId).toBe(next)
    expect(host.textContent).not.toContain('Previously authorized')
    expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline.mock.calls.map(([id]) => id)).toEqual(next === 'B' ? ['B'] : [])
  } finally { await h.close() }
})

it('preserves a confirmed newer grant when a losing request returns a late scoped 404', async () => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    h.t.resolve(snapshot())
    await h.loading; await settle()
    h.ready()
    h.net.subscribed('A', watermark)
    await settle()
    h.net.event({ type: 'channel_access_revoked', channel_id: 'A' })
    h.net.event({ type: 'channel_access_lost', channel_id: 'A' })
    h.net.event({ type: 'channel_access_gained', channel_id: 'A' })
    await vi.advanceTimersByTimeAsync(500)
    await h.session.sync.watch('A')
    await settle()
    expect(h.session.sync.get().channels.A.state).not.toBe('unavailable')
    fallback.resolve(channelDenied)
    await settle()
    expect(h.session.sync.get().channels.A.state).not.toBe('unavailable')
  } finally { await h.close() }
})

it.each([
  { next: ['B'], archived: false, want: 'B' },
  { next: ['A', 'B'], archived: true, want: 'B' },
  { next: [], archived: false, want: null },
  { next: ['B', 'A'], archived: false, want: 'A' },
])('checks first authoritative list drift after fallback L with rows $next and archived=$archived', async ({ next, archived, want }) => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    const newer = list(next)
    if (archived) newer.channels[0].archived = true
    h.listChannels.mockResolvedValue(ok(newer))
    fallback.resolve(snapshot())
    await h.loading; await settle()
    const host = h.renderWorkspace()
    expect(host.textContent).toContain(body)
    h.ready()
    await vi.advanceTimersByTimeAsync(500)
    expect(h.listChannels).toHaveBeenCalledOnce()
    expect(h.session.channels.get().selectedId).toBe(want)
    expect(h.navigation.get().target?.channelId).toBe(want)
    if (want !== 'A') expect(h.session.topics.get('A').lines).toEqual([])
  } finally { await h.close() }
})

it('cancels an armed grace on a route change and fences a late fallback conflict after claim', async () => {
  const h = harness('A')
  try {
    h.me.resolve(identity); h.core.resolve(); h.l.resolve(listOnly(['A', 'B']))
    await vi.advanceTimersByTimeAsync(249)
    h.navigation.navigate({ type: 'channel', organizationId: 'o', channelId: 'B' })
    await vi.advanceTimersByTimeAsync(1)
    await h.loading
    expect(h.readStartupTimeline).toHaveBeenCalledOnce()
    expect(h.session.channels.get().selectedId).toBe('B')
  } finally { await h.close() }

  const late = harness('A')
  try {
    const fallback = await startRace(late)
    late.t.resolve(snapshot())
    await late.loading; await settle()
    const epoch = late.session.sync.get().historyEpoch
    fallback.resolve(denied(409, 'history_generation_changed'))
    await settle()
    expect(late.session.sync.get().historyEpoch).toBe(epoch)
    expect(late.loadTimeline).not.toHaveBeenCalled()
  } finally { await late.close() }
})

it.each([
  { cell: 'F0', headers: 'before readiness' },
  { cell: 'D1', headers: 'during grace' },
])('keeps one read when $cell headers arrive $headers on both routes', async ({ headers }) => {
  for (const route of [null, 'A']) {
    const h = harness(route)
    try {
      await settle()
      if (headers === 'before readiness') h.readStartupTimeline.mock.calls[0][4]?.onHeaders()
      h.me.resolve(identity); h.core.resolve(); h.l.resolve(listOnly(['A']))
      await vi.advanceTimersByTimeAsync(100)
      if (headers === 'during grace') h.readStartupTimeline.mock.calls[0][4]?.onHeaders()
      await vi.advanceTimersByTimeAsync(500)
      expect(h.openSession).not.toHaveBeenCalled()
      expect(h.readStartupTimeline).toHaveBeenCalledOnce()
      h.t.resolve(snapshot())
      await h.loading; await settle()
      expect(h.openSession).toHaveBeenCalledOnce()
      expect(h.loadTimeline).not.toHaveBeenCalled()
      expect(h.readInitialTimeline).not.toHaveBeenCalled()
    } finally { await h.close() }
  }
})

it('prefers the original authorized empty default when both results are ready together', async () => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    fallback.resolve(namedSnapshot('Losing candidate'))
    h.t.resolve(ok({ timeline: null }))
    await h.loading; await settle()
    expect(h.session.channels.get().selectedId).toBe('A')
    expect(h.openSession.mock.calls[0][9]?.staged?.timeline).toBeUndefined()
    expect(h.seedTimelineAuthors).not.toHaveBeenCalled()
    expect(h.loadTimeline).toHaveBeenCalledOnce()
    expect(h.renderWorkspace().textContent).not.toContain('Losing candidate')
  } finally { await h.close() }
})

it('keeps a different Channel from an in-flight A11 even when its stale list contains the denied ID', async () => {
  const h = harness()
  const a11 = deferred<Result<ChannelList>>()
  h.listChannels.mockReturnValue(a11.promise)
  try {
    const fallback = await startRace(h, ['A'])
    h.t.resolve(snapshot())
    await h.loading; await settle()
    h.renderWorkspace()
    expect(h.navigation.get().target?.channelId).toBe('A')
    h.ready()
    await vi.advanceTimersByTimeAsync(500)
    expect(h.listChannels).toHaveBeenCalledOnce()
    fallback.resolve(channelDenied)
    await settle()
    expect(h.session.channels.get().selectedId).toBeNull()
    a11.resolve(ok(list(['A', 'B'])))
    await settle()
    expect(h.session.channels.get().channels.map(row => row.id)).toEqual(['B'])
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.navigation.get().target?.channelId).toBe('B')
    expect(h.loadTimeline.mock.calls.map(([id]) => id)).toEqual(['B'])
  } finally { await h.close() }
})

it('fences the fallback-backed default on revoke before selecting the next authoritative Channel', async () => {
  const h = harness()
  try {
    const fallback = await startRace(h)
    h.listChannels.mockResolvedValue(ok(list(['B'])))
    fallback.resolve(namedSnapshot('Revoked startup page'))
    await h.loading; await settle()
    expect(h.renderWorkspace().textContent).toContain('Revoked startup page')
    h.ready()
    h.net.event({ type: 'channel_access_revoked', channel_id: 'A' })
    await settle()
    expect(h.session.topics.get('A').lines).toEqual([])
    expect(h.renderWorkspace().textContent).not.toContain('Revoked startup page')
    await vi.advanceTimersByTimeAsync(500)
    expect(h.navigation.get().target?.channelId).toBe('B')
    expect(h.session.channels.get().selectedId).toBe('B')
  } finally { await h.close() }
})

it('does not let a losing startup page republish a Message moved after the fallback claim', async () => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    fallback.resolve(snapshot())
    await h.loading; await settle()
    h.ready()
    h.net.subscribed('A', watermark)
    await settle()
    const move = watermark + 1
    const root = record(watermark, 'A')
    const moved = { ...root, topic_id: 'T', version: move }
    h.net.pages.A = ok({ history_generation: generation, as_of_seq: move, observed_seq: move, has_more: false, messages: [moved] })
    const fresh = list(['A'])
    fresh.channels[0].as_of_seq = move
    h.listChannels.mockResolvedValue(ok(fresh))
    h.net.event({ type: 'message', kind: 'move', channel_id: 'A', seq: move, version: move, history_generation: generation,
      operation_id: '00000000-0000-4000-8000-000000001402', root_id: root.id, source_topic_id: null, destination_topic_id: 'T' })
    await settle()
    expect(h.session.sync.get().channels.A.mutationSeq).toBe(move)
    h.t.resolve(namedSnapshot('Unmoved content'))
    await settle()
    expect(h.session.sync.get().channels.A.mutationSeq).toBe(move)
    expect(h.session.topics.get('A').lines.some(line => line.kind === 'message' && line.message.id === root.id)).toBe(false)
    expect(h.seedTimelineAuthors).not.toHaveBeenCalled()
  } finally { await h.close() }
})

it('keeps a current grant confirmed by a gain notice ahead of a late scoped denial', async () => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    h.t.resolve(snapshot())
    await h.loading; await settle()
    h.ready()
    h.net.subscribed('A', watermark)
    h.net.event({ type: 'channel_access_gained', channel_id: 'A' })
    await settle()
    fallback.resolve(channelDenied)
    await settle()
    expect(h.session.sync.get().channels.A.state).toBe('ready')
    expect(h.session.channels.get().selectedId).toBe('A')
  } finally { await h.close() }
})

it('does not reopen the used slot when a route switch retires an in-flight fallback', async () => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    h.navigation.navigate({ type: 'channel', organizationId: 'o', channelId: 'B' })
    await h.loading; await settle()
    fallback.resolve(forbidden)
    await settle()
    expect(h.auth.organizationStatus).toBe('ready')
    expect(h.session.channels.get().selectedId).toBe('B')
    expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline.mock.calls.map(([id]) => id)).toEqual(['B'])
  } finally { await h.close() }
})

it('leaves a failed third read to normal retryable recovery', async () => {
  const h = harness('A')
  try {
    const fallback = await startRace(h)
    h.loadTimeline.mockResolvedValueOnce(network)
    fallback.resolve(network); h.t.resolve(network)
    await h.loading; await settle()
    expect(h.session.topics.get('A').main.error).toBe(true)
    h.ready()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(h.openSession).toHaveBeenCalledOnce()
    expect(h.readStartupTimeline).toHaveBeenCalledTimes(2)
    expect(h.readInitialTimeline).not.toHaveBeenCalled()
    expect(h.loadTimeline).toHaveBeenCalledOnce()
  } finally { await h.close() }
})
