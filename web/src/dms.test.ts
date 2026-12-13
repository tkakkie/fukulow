import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createActivity } from './activity'
import { createDms, type DmsApi } from './dms'
import type { Dm, Result } from './api'
import { dm } from './dm-test-helpers'
const ok = <T>(data: T): Result<T> => ({ ok: true, data })
const held = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r }); return { promise, resolve } }
const flush = async () => { for (let i = 0; i < 20; i++) await Promise.resolve() }
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(0) })
afterEach(() => vi.useRealTimers())
function client(timeoutMs = 1000) {
  let rows: Dm[] = [], watched = false
  const baseline = vi.fn(), drop = vi.fn(), select = vi.fn(), processed = vi.fn()
  const api = {
    changes: vi.fn<DmsApi['changes']>(async q => ok({ dms: rows.map(({ id, kind, peer }) => ({ id, kind, peer })), next_cursor: `${q.lane}-cursor`, caught_up: true })),
    list: vi.fn<DmsApi['list']>(async q => ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: q.channel_id ? rows.filter(row => q.channel_id?.includes(row.id)) : rows, next_cursor: null })),
    open: vi.fn<DmsApi['open']>(async () => ok(rows[0]!)),
  }
  let dms!: ReturnType<typeof createDms>
  const activity = createActivity({ watched: () => watched, random: () => 0.5,
    kind: id => dms.get().rows.some(row => row.identity.id === id) ? 'dm' : undefined,
    access: id => dms.access(id), revoke: id => dms.access(id, true),
  })
  dms = createDms({ api, activity, watched: () => watched, baseline, drop, select, processed, timeoutMs, random: () => 0.5 })
  return { dms, activity, api, baseline, drop, select, processed,
    set rows(value: Dm[]) { rows = value }, set watched(value: boolean) { watched = value },
    async ready() { dms.ready(); activity.notice({ type: 'activity_ready' }); await vi.advanceTimersByTimeAsync(1000) },
    close() { dms.close(); activity.close() },
  }
}

it('lost notices and delayed COMMIT converge on the existing O5 schedule with no Message or selection effects', async () => {
  const c = client(); await c.ready()
  expect(c.dms.get().rows).toEqual([])
  c.rows = [dm('old-renewed')]
  await vi.advanceTimersByTimeAsync(15_000)
  expect(c.dms.get().rows.map(r => r.identity.id)).toEqual(['old-renewed'])
  expect(c.baseline).toHaveBeenCalledWith(dm('old-renewed'), true)
  expect(c.select).not.toHaveBeenCalled()
  expect(c.api.changes.mock.calls.some(([q]) => q.lane === 'delta' && q.cursor === 'delta-cursor')).toBe(true)
  expect(c.api.changes.mock.calls.some(([q]) => q.lane === 'coverage' && q.cursor === 'coverage-cursor')).toBe(true)
  c.close(); expect(vi.getTimerCount()).toBe(0)
})

it('history reset aborts and fences old discovery and open results before restarting every lane', async () => {
  const c = client(); c.rows = [dm('old')]; await c.ready()
  c.dms.browse(); await vi.advanceTimersByTimeAsync(1000)
  const old = held<Awaited<ReturnType<DmsApi['changes']>>>(), opening = held<Result<Dm>>()
  c.api.changes.mockReturnValueOnce(old.promise)
  await vi.advanceTimersByTimeAsync(14_000)
  const signal = c.api.changes.mock.calls.at(-1)![1]
  c.api.open.mockReturnValueOnce(opening.promise)
  const pendingOpen = c.dms.open('peer-old')
  c.dms.resetHistory(); await flush()
  expect(signal.aborted).toBe(true)
  expect(c.dms.get()).toMatchObject({ rows: [], busy: false, budget: 5 })
  expect(c.dms.get().recoveryPeer).toBeUndefined()
  old.resolve(ok({ dms: [dm('late')], next_cursor: 'stale', caught_up: true }))
  opening.resolve(ok(dm('late'))); await pendingOpen; await flush()
  expect(c.dms.get().rows).toEqual([]); expect(c.select).not.toHaveBeenCalled()
  c.rows = [dm('new', { as_of_seq: 0 })]; c.api.changes.mockClear()
  await c.ready(); c.dms.browse(); await vi.advanceTimersByTimeAsync(1000)
  expect(c.api.changes.mock.calls.slice(0, 2).map(([q]) => q)).toEqual([{ lane: 'delta' }, { lane: 'coverage' }])
  expect(c.dms.get().rows.map(r => r.identity.id)).toEqual(['new'])
  c.close()
})

it('duplicate reordered notices coalesce behind one in-flight request and one queued demand', async () => {
  const c = client(10_000), old = held<Awaited<ReturnType<DmsApi['changes']>>>()
  c.api.changes.mockReturnValueOnce(old.promise)
  await c.ready()
  for (let i = 0; i < 50; i++) {
    c.activity.notice({ type: 'dm_list_changed' })
    c.activity.notice({ type: 'channel_activity', channel_id: 'A', seq: i })
  }
  expect(c.api.changes).toHaveBeenCalledOnce(); expect(c.dms.get().queued).toBe(true)
  old.resolve(ok({ dms: [dm('stale')], next_cursor: 'stale', caught_up: true })); await flush()
  expect(c.dms.get().rows).toEqual([]); expect(c.dms.get().lanes.delta.cursor).toBeUndefined()
  c.rows = [dm('fresh')]
  await vi.advanceTimersByTimeAsync(1000)
  // Coverage still owns its reserved initial slot; the 100 coalesced notices add one delta for the fenced boundary.
  expect(c.api.changes.mock.calls.map(([q]) => [q.lane, q.cursor])).toEqual([['delta', undefined], ['coverage', undefined], ['delta', undefined]])
  expect(c.dms.get().rows.map(r => r.identity.id)).toEqual(['fresh'])
  expect(c.dms.get().lanes.coverage.cursor).toBe('coverage-cursor')
  c.close()
})

it('timeout aborts old work and a late success cannot overwrite the current request or exceed five starts', async () => {
  const c = client(), late = held<Awaited<ReturnType<DmsApi['changes']>>>()
  c.api.changes.mockReturnValueOnce(late.promise); await c.ready()
  const signal = c.api.changes.mock.calls[0]![1]
  expect(signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(2000); expect(signal.aborted).toBe(true)
  c.rows = [dm('current')]
  await vi.advanceTimersByTimeAsync(14_000)
  expect(c.dms.get().rows.some(row => row.identity.id === 'current')).toBe(true)
  late.resolve(ok({ dms: [dm('late')], next_cursor: 'late', caught_up: true })); await flush()
  expect(c.dms.get().rows.some(row => row.identity.id === 'late')).toBe(false)
  const calls = c.api.changes.mock.calls.length + c.api.list.mock.calls.length
  expect(calls).toBeLessThanOrEqual(10)
  c.close()
})

it('O5 coalesces with Retry-After and does not restart the independent schedule or retry a discovery slot early', async () => {
  const c = client()
  c.api.changes.mockResolvedValueOnce({ ok: false, kind: 'http', status: 429, retryAfterMs: 60_000 })
  await c.ready()
  for (let i = 0; i < 10; i++) c.activity.notice({ type: 'dm_list_changed' })
  await vi.advanceTimersByTimeAsync(59_000)
  expect(c.api.changes.mock.calls.filter(([q]) => q.lane === 'delta')).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(14_000)
  expect(c.api.changes.mock.calls.filter(([q]) => q.lane === 'delta')).toHaveLength(2)
  c.close()
})

it('rejects an oversized discovery page and applies a valid retry in the next delta slot', async () => {
  const c = client()
  const dms = Array.from({ length: 51 }, (_, i) => dm(`oversized-${i}`))
  c.api.changes.mockResolvedValueOnce(ok({ dms, next_cursor: 'oversized', caught_up: true }))
  await c.ready()
  expect(c.dms.get()).toMatchObject({ rows: [], request: undefined, lanes: { delta: { attempt: 1, error: true, stopped: false } } })
  expect(c.processed).not.toHaveBeenCalled()

  c.rows = [dm('valid')]
  await vi.advanceTimersByTimeAsync(15_000)
  expect(c.api.changes.mock.calls.filter(([q]) => q.lane === 'delta').map(([q]) => q)).toEqual([{ lane: 'delta' }, { lane: 'delta' }])
  expect(c.dms.get()).toMatchObject({ request: undefined, lanes: { delta: { attempt: 0, cursor: 'delta-cursor', error: false } } })
  expect(c.dms.get().rows.map(row => row.identity.id)).toEqual(['valid'])
  c.close()
})

it.each([
  { next_cursor: 'bad', caught_up: undefined as unknown as boolean },
  { next_cursor: 42 as unknown as string, caught_up: true },
])('retires a discovery attempt with malformed continuation fields %j without applying its rows', async continuation => {
  const c = client()
  c.api.changes.mockResolvedValueOnce(ok({ ...continuation, dms: [dm('bad')] }))
  await c.ready()
  expect(c.dms.get()).toMatchObject({ rows: [], request: undefined, lanes: {
    delta: { cursor: undefined, attempt: 1, error: true }, coverage: { cursor: 'coverage-cursor' },
  } })
  expect(c.processed).not.toHaveBeenCalled()
  c.close()
})

it('rounds a fractional Retry-After up before passing it to the DM scheduler', async () => {
  const c = client()
  c.api.changes.mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 2_000.5 })
  await c.ready()
  expect(c.dms.get().request).toBeUndefined()
  expect(c.dms.get().lanes.delta.retryAt).toBe(2_201)
  c.close()
})

it('plans, wakes and records a DM retry when a fake clock reports fractional milliseconds', async () => {
  const start = 1_700_000_001_000
  vi.setSystemTime(start)
  const now = Date.now.bind(Date)
  const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 0.5)
  try {
    const c = client()
    c.api.changes.mockResolvedValueOnce({ ok: false, kind: 'network', retryAfterMs: 2_000 })
    await c.ready()
    expect(c.api.changes.mock.calls.map(([query]) => query.lane)).toEqual(['delta', 'coverage'])
    expect(c.dms.get().lanes.delta.retryAt).toBe(start + 2_200)
    c.close()
  } finally {
    clock.mockRestore()
  }
})

it('unknown open outcome traverses authorized pages while definitive refusals never retry POST', async () => {
  const c = client(); await c.ready()
  c.api.open.mockResolvedValueOnce({ ok: false, kind: 'network' })
  const first = [dm('other')], found = dm('target', { peer: { id: 'target-peer', name: 'Target', active: false } })
  c.api.list.mockImplementation(async q => q.channel_id ? ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: [], next_cursor: null }) : q.cursor ? ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: [found], next_cursor: null }) : ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: first, next_cursor: 'below-other' }))
  await c.dms.open('target-peer'); await vi.advanceTimersByTimeAsync(2000)
  expect(c.api.open).toHaveBeenCalledOnce(); expect(c.select).toHaveBeenCalledWith('target')
  expect(c.dms.get().recoveryAbsent).toBe(false)
  c.api.open.mockResolvedValueOnce({ ok: false, kind: 'http', status: 403, error: 'forbidden' })
  await c.dms.open('denied'); await vi.advanceTimersByTimeAsync(60_000)
  expect(c.api.open).toHaveBeenCalledTimes(2)
  expect(c.dms.get().message).toContain('権限')
  c.close()
})

it('stale open cannot select or restore a row and current list recovery selects only after authorization', async () => {
  const c = client(); await c.ready()
  const old = held<Result<Dm>>(), reread = held<Awaited<ReturnType<DmsApi['list']>>>()
  c.api.open.mockReturnValueOnce(old.promise)
  const opening = c.dms.open('peer-A')
  c.activity.notice({ type: 'dm_list_changed' })
  c.api.list.mockReturnValueOnce(reread.promise)
  old.resolve(ok(dm('A'))); await flush()
  // The one read-only re-read is fenced too, so only list recovery may select.
  expect(c.api.list.mock.calls.at(-1)![0]).toEqual({ channel_id: ['A'] })
  c.activity.notice({ type: 'dm_list_changed' })
  reread.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: [dm('A')], next_cursor: null })); await opening; await flush()
  expect(c.select).not.toHaveBeenCalled(); expect(c.dms.get().rows).toEqual([])
  c.rows = [dm('A')]; await vi.advanceTimersByTimeAsync(2000)
  expect(c.select).toHaveBeenCalledWith('A')
  expect(c.api.open).toHaveBeenCalledOnce()
  c.close()
})

it('a fenced open re-reads its DM once under current authority and selects without waiting for an O5 list slot (#956)', async () => {
  for (const renew of [false, true]) {
    const c = client(); c.rows = [dm('M')]; await c.ready()
    if (renew) c.dms.peerRefusal('M', { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' })
    // Another DM notice spends this O5 run's shared slots, so list recovery would wait for the next run.
    c.activity.notice({ type: 'dm_list_changed' }); await vi.advanceTimersByTimeAsync(1000)
    const target = renew ? 'M' : 'G'
    const first = held<Result<Dm>>(), reread = held<Awaited<ReturnType<DmsApi['list']>>>()
    c.api.open.mockReturnValueOnce(first.promise)
    let returned = false
    const opening = c.dms.open(`peer-${target}`, renew).then(() => { returned = true })
    c.rows = [dm('M'), dm('G')]
    // The open's own commit notice arrives before its response and fences the snapshot.
    c.activity.notice({ type: 'dm_list_changed' }); await vi.advanceTimersByTimeAsync(300)
    expect(c.dms.get().budget).toBe(0)
    const listsBefore = c.api.list.mock.calls.length, lists = listsBefore + c.api.changes.mock.calls.length
    c.api.list.mockReturnValueOnce(reread.promise)
    first.resolve(ok(dm(target))); await flush()
    // One POST only: the re-read is a read-only GET by id, never a repeated (possibly renewing) POST.
    expect(c.api.open.mock.calls.map(([body]) => body)).toEqual([{ member_id: `peer-${target}`, ...(renew ? { renew: true } : {}) }])
    expect(c.api.list.mock.calls.slice(listsBefore).map(([q]) => q)).toEqual([{ channel_id: [target] }])
    // The caller (Workspace.handleOpenDm) navigates from the selection open() leaves, so it must wait for the re-read.
    expect(returned).toBe(false); expect(c.dms.get().busy).toBe(true)
    reread.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: [dm(target)], next_cursor: null })); await opening
    expect(c.dms.get().selected).toBe(target)
    expect(c.select).toHaveBeenCalledWith(target)
    expect(c.dms.get().rows.some(row => row.identity.id === target)).toBe(true)
    if (renew) expect(c.dms.get().sendBlocks.M).toBeUndefined()
    expect(c.dms.get().busy).toBe(false)
    expect(c.api.list.mock.calls.length + c.api.changes.mock.calls.length).toBe(lists + 1)
    c.close()
  }
})

it('the fenced-open re-read falls back to list recovery and never leaves open() busy (#956)', async () => {
  const list = (dms: Dm[]) => ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms, next_cursor: null })
  // Fence the POST reply with the open's own notice, then answer the re-read with `reread`.
  async function fencedOpen(c: ReturnType<typeof client>, id: string, renew: boolean, reread: Awaited<ReturnType<DmsApi['list']>>, during?: () => void) {
    const reply = held<Result<Dm>>(), read = held<Awaited<ReturnType<DmsApi['list']>>>()
    c.api.open.mockReturnValueOnce(reply.promise); c.api.list.mockReturnValueOnce(read.promise)
    const opening = c.dms.open(`peer-${id}`, renew)
    c.activity.notice({ type: 'dm_list_changed' })
    reply.resolve(ok(dm(id))); await flush()
    during?.()
    read.resolve(reread); await opening; await flush()
  }
  // Two fenced opens on one client each re-read once and select.
  let c = client(); await c.ready()
  await fencedOpen(c, 'A', false, list([dm('A')]))
  await fencedOpen(c, 'B', false, list([dm('B')]))
  expect(c.select.mock.calls).toEqual([['A'], ['B']]); expect(c.api.open).toHaveBeenCalledTimes(2)
  expect(c.dms.get().busy).toBe(false); c.close()
  // A disconnect during the POST skips the re-read; recovery owns selection after resume.
  c = client(); await c.ready()
  const reply = held<Result<Dm>>(); c.api.open.mockReturnValueOnce(reply.promise)
  const opening = c.dms.open('peer-A'); c.activity.disconnected()
  const lists = c.api.list.mock.calls.length
  reply.resolve(ok(dm('A'))); await opening; await flush()
  expect(c.api.list).toHaveBeenCalledTimes(lists); expect(c.select).not.toHaveBeenCalled()
  expect(c.dms.get()).toMatchObject({ busy: false, recoveryPeer: 'peer-A' }); c.close()
  // A failed re-read of a confirmed renewal keeps the renewal for recovery, which clears the send block.
  c = client(); c.rows = [dm('A')]; await c.ready()
  c.dms.peerRefusal('A', { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' })
  await fencedOpen(c, 'A', true, { ok: false, kind: 'network' })
  expect(c.select).not.toHaveBeenCalled(); expect(c.dms.get()).toMatchObject({ busy: false, recoveryPeer: 'peer-A' })
  expect(c.dms.get().message).toBe('')
  await vi.advanceTimersByTimeAsync(2000)
  expect(c.select).toHaveBeenCalledWith('A'); expect(c.dms.get().sendBlocks.A).toBeUndefined(); c.close()
  // A current re-read of a renewal whose peer is inactive again does not clear the send block.
  c = client(); c.rows = [dm('A')]; await c.ready()
  c.dms.peerRefusal('A', { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' })
  await fencedOpen(c, 'A', true, list([dm('A', { peer: { id: 'peer-A', name: 'Peer A', active: false } })]))
  expect(c.select).toHaveBeenCalledWith('A'); expect(c.dms.get().sendBlocks.A).toBe('dm_peer_access_lapsed'); c.close()
  // A re-read without the DM (access lost meanwhile) never selects; list recovery decides.
  c = client(); await c.ready()
  await fencedOpen(c, 'A', false, list([]))
  expect(c.select).not.toHaveBeenCalled(); expect(c.dms.get()).toMatchObject({ busy: false, recoveryPeer: 'peer-A' }); c.close()
  // History reset during the re-read aborts it without selection or recovery.
  c = client(); await c.ready()
  let signal: AbortSignal | undefined
  await fencedOpen(c, 'A', false, list([dm('A')]), () => { signal = c.api.list.mock.calls.at(-1)![1]; c.dms.resetHistory() })
  expect(signal?.aborted).toBe(true); expect(c.select).not.toHaveBeenCalled()
  expect(c.dms.get()).toMatchObject({ busy: false, rows: [] }); expect(c.dms.get().recoveryPeer).toBeUndefined(); c.close()
})

it.each<[string, Dm[]]>([
  ['null dms', null as unknown as Dm[]],
  ['oversized page', Array.from({ length: 51 }, (_, i) => dm(i === 0 ? 'A' : String(i)))],
  ['null peer', [{ ...dm('A'), peer: null as unknown as Dm['peer'] }]],
  ['malformed baseline position', [dm('A', { as_of_seq: 1.5 })]],
  ['missing baseline count', [dm('A', { main_unread_count: undefined })]],
])('a fenced-open re-read with %s recovers the confirmed DM and lets a later open apply', async (_case, dms) => {
  const c = client(); await c.ready()
  const reply = held<Result<Dm>>()
  c.api.open.mockReturnValueOnce(reply.promise)
  c.api.list.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms, next_cursor: null }))
  const opening = c.dms.open('peer-A')
  c.activity.notice({ type: 'dm_list_changed' })
  reply.resolve(ok(dm('A')))
  await opening
  expect(c.api.list).toHaveBeenCalledWith({ channel_id: ['A'] }, expect.any(AbortSignal))
  expect(c.dms.get()).toMatchObject({ busy: false, recoveryPeer: 'peer-A' })
  expect(c.select).not.toHaveBeenCalled()

  c.api.open.mockResolvedValueOnce(ok(dm('B')))
  await c.dms.open('peer-B')
  expect(c.select.mock.calls).toEqual([['B']])
  expect(c.dms.get().selected).toBe('B')
  c.close()
})

it('a null open response enters recovery and lets a later open apply', async () => {
  const c = client(); await c.ready()
  c.api.open.mockResolvedValueOnce(ok(null as unknown as Dm))
  await c.dms.open('peer-A')
  expect(c.dms.get()).toMatchObject({ busy: false, recoveryPeer: 'peer-A' })
  c.api.open.mockResolvedValueOnce(ok(dm('B')))
  await c.dms.open('peer-B')
  expect(c.select.mock.calls).toEqual([['B']]); c.close()
})

it('peer refusal never automatically resends or renews and only explicit renewal clears its send block', async () => {
  const c = client(); c.rows = [dm('A')]; await c.ready()
  c.dms.peerRefusal('A', { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(c.api.open).not.toHaveBeenCalled()
  await c.dms.open('peer-A')
  expect(c.api.open.mock.calls[0]![0]).toEqual({ member_id: 'peer-A' })
  expect(c.dms.get().sendBlocks.A).toBe('dm_peer_access_lapsed')
  await c.dms.open('peer-A', true)
  expect(c.api.open.mock.calls[1]![0]).toEqual({ member_id: 'peer-A', renew: true })
  expect(c.dms.get().sendBlocks.A).toBeUndefined()
  c.close()
})

it('terminal Session or Organization loss stops discovery recovery and timers', async () => {
  for (const status of [401, 404]) {
  const c = client(); c.rows = [dm('denied')]
  c.api.changes.mockResolvedValueOnce({ ok: false, kind: 'http', status, error: status === 404 ? 'organization_unavailable' : 'invalid credentials' })
  await c.ready()
  const calls = c.api.changes.mock.calls.length
  c.activity.notice({ type: 'dm_list_changed' }); c.dms.browse(); await c.dms.open('peer')
  await vi.advanceTimersByTimeAsync(90_000)
  expect(c.api.changes).toHaveBeenCalledTimes(calls); expect(c.api.open).not.toHaveBeenCalled(); expect(c.api.list).not.toHaveBeenCalled()
  c.close()
  }
})

it('a terminal response from retired discovery or open work cannot close the replacement history', async () => {
  const c = client(10_000)
  const discovery = held<Awaited<ReturnType<DmsApi['changes']>>>(), opening = held<Result<Dm>>()
  c.api.changes.mockReturnValueOnce(discovery.promise)
  c.api.open.mockReturnValueOnce(opening.promise)
  await c.ready()
  const old = c.dms.open('peer-old')
  c.dms.resetHistory()
  c.rows = [dm('current')]
  await c.ready()
  const unavailable = { ok: false, kind: 'http', status: 404, error: 'organization_unavailable' } as const
  discovery.resolve(unavailable)
  opening.resolve(unavailable)
  await old; await flush()
  c.dms.browse(); await vi.advanceTimersByTimeAsync(1000)
  expect(c.dms.get()).toMatchObject({ closed: false, busy: false, message: '' })
  expect(c.dms.get().lanes.browse.done).toBe(true)
  expect(c.dms.get().rows.map(row => row.identity.id)).toEqual(['current'])
  c.close()
})

it('disconnect fences responses and close cancels abort-ignoring work across Organization replacement', async () => {
  const c = client(5000), late = held<Awaited<ReturnType<DmsApi['changes']>>>()
  c.api.changes.mockReturnValueOnce(late.promise); await c.ready()
  c.activity.disconnected(); expect(c.api.changes.mock.calls[0]![1].aborted).toBe(true)
  late.resolve(ok({ dms: [dm('old')], next_cursor: 'old', caught_up: true })); await flush()
  expect(c.dms.get().rows).toEqual([])
  c.rows = [dm('fresh')]; await c.ready()
  expect(c.dms.get().rows.some(row => row.identity.id === 'fresh')).toBe(true)
  c.close(); const calls = c.api.changes.mock.calls.length
  await vi.advanceTimersByTimeAsync(90_000); expect(c.api.changes).toHaveBeenCalledTimes(calls)
  expect(vi.getTimerCount()).toBe(0)
})

it('a confirmed renewal with a fenced POST snapshot clears the send block only after current list recovery', async () => {
  const c = client(); c.rows = [dm('A')]; await c.ready()
  c.dms.peerRefusal('A', { ok: false, kind: 'http', status: 409, error: 'dm_peer_access_lapsed' })
  const response = held<Result<Dm>>(), reread = held<Awaited<ReturnType<DmsApi['list']>>>()
  c.api.open.mockReturnValueOnce(response.promise)
  const renewing = c.dms.open('peer-A', true)
  c.activity.notice({ type: 'dm_list_changed' })
  c.api.list.mockReturnValueOnce(reread.promise)
  response.resolve(ok(dm('A'))); await flush()
  c.activity.notice({ type: 'dm_list_changed' })
  reread.resolve(ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: [dm('A')], next_cursor: null })); await renewing; await flush()
  expect(c.dms.get().sendBlocks.A).toBe('dm_peer_access_lapsed')
  await vi.advanceTimersByTimeAsync(2000)
  expect(c.select).toHaveBeenCalledWith('A')
  expect(c.dms.get().sendBlocks.A).toBeUndefined()
  c.close()
})

it('a frozen held-id batch honors Retry-After without spinning wakeups while O5 adds demand', async () => {
  const c = client(); c.rows = [dm('A')]; await c.ready()
  c.api.list.mockResolvedValueOnce({ ok: false, kind: 'http', status: 503, retryAfterMs: 60_000 })
  c.dms.refresh(); await vi.advanceTimersByTimeAsync(1000)
  const calls = c.api.list.mock.calls.length, updates = vi.fn()
  const discoveryCalls = c.api.changes.mock.calls.length
  c.dms.subscribe(updates)
  await vi.advanceTimersByTimeAsync(58_000)
  expect(c.api.list).toHaveBeenCalledTimes(calls)
  expect(c.api.changes.mock.calls.length).toBeGreaterThanOrEqual(discoveryCalls + 4)
  expect(updates.mock.calls.length).toBeLessThan(30)
  await vi.advanceTimersByTimeAsync(16_000)
  expect(c.api.list.mock.calls.length).toBeGreaterThan(calls)
  c.close()
})

it('a refused held-id lane stays visibly failed until refresh notice reconnect or O5 recovers it', async () => {
  for (const trigger of ['refresh', 'notice', 'reconnect', 'periodic']) {
    const c = client(); c.rows = [dm('A')]
    c.api.list.mockResolvedValueOnce({ ok: false, kind: 'http', status: 400, error: 'invalid input' })
    await c.ready()
    expect(c.api.list).toHaveBeenCalledOnce()
    expect(c.dms.get().status).toBe('error')
    expect(c.dms.get().message).not.toBe('')
    if (trigger === 'refresh') c.dms.refresh()
    if (trigger === 'notice') c.activity.notice({ type: 'dm_list_changed' })
    if (trigger === 'reconnect') { c.activity.disconnected(); c.dms.ready(); c.activity.notice({ type: 'activity_ready' }) }
    await vi.advanceTimersByTimeAsync(16_000)
    expect(c.api.list.mock.calls.length).toBeGreaterThan(1)
    expect(c.dms.get().rows[0]?.baseline).toEqual(dm('A'))
    expect(c.dms.get().status).toBe('ready')
    c.close()
  }
})

it('Unread-only DM responses cannot cover Mention invalidations and retry through the shared schedule', async () => {
  const c = client(); c.rows = [dm('A', { mention_unread_count: 2 })]
  c.api.list.mockResolvedValueOnce(ok({ history_generation: '00000000-0000-4000-8000-000000000515', dms: [{ ...dm('A'), mention_unread_count: undefined } as unknown as Dm], next_cursor: null }))
  await c.ready()
  expect(c.baseline).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(16_000)
  expect(c.baseline).toHaveBeenCalledWith(dm('A', { mention_unread_count: 2 }), true)
  c.close()
})

it('a DM list notice after the initial discovery attempts discovers the new DM before the next O5 run (#956)', async () => {
  const c = client(); await c.ready()
  const deltas = () => c.api.changes.mock.calls.filter(([q]) => q.lane === 'delta').length
  expect(deltas()).toBe(1)
  // Own open work never spends the notice delta.
  c.rows = [dm('own')]
  await c.dms.open('peer-own'); await vi.advanceTimersByTimeAsync(1000)
  expect(deltas()).toBe(1)
  c.rows = [dm('own'), dm('new')]
  c.activity.notice({ type: 'dm_list_changed' })
  await vi.advanceTimersByTimeAsync(1000)
  expect(deltas()).toBe(2)
  expect(c.dms.get().rows.map(r => r.identity.id)).toContain('new')
  c.close()
})

it('a notice about a known DM leaves the notice delta for a later undiscovered DM (#956)', async () => {
  const c = client(); c.rows = [dm('known')]; await c.ready()
  const deltas = () => c.api.changes.mock.calls.filter(([q]) => q.lane === 'delta').length
  expect(c.dms.get().rows.map(r => r.identity.id)).toEqual(['known'])
  expect(deltas()).toBe(1)
  c.activity.notice({ type: 'channel_activity', channel_id: 'known', seq: 5 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(deltas()).toBe(1)
  c.rows = [dm('known'), dm('new')]
  c.activity.notice({ type: 'channel_activity', channel_id: 'new', seq: 1 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(deltas()).toBe(2)
  expect(c.dms.get().rows.map(r => r.identity.id)).toContain('new')
  c.close()
})
