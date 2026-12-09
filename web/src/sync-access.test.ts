import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { controllerClient, flush, ready, record } from './sync-test-helpers'

beforeEach(() => vi.useFakeTimers())
afterEach(() => vi.useRealTimers())

it('an explicit retry after a terminal refusal fetches and subscribes again through the timeline delegate', async () => {
  const client = controllerClient()
  await ready(client)
  await client.feed({ type: 'error_event', channel: 'A', code: 'channel_not_found' })
  const t = client.sync.getTimeline('A')
  expect(t.get().status).toBe('unavailable')
  const history = (await client.feed({ type: 'refresh', channel: 'A' })).find(e => e.type === 'fetch_history')!
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: history, messages: [record(100)], has_more: true })
  expect(t.get().status).toBe('ready')
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
  expect(t.get().status).toBe('ready')
  await client.sync.close()
})

it('controller async channel_not_found marks a confirmed Channel unavailable without automatic recovery', async () => {
  const client = controllerClient()
  await ready(client)
  expect(await client.feed({ type: 'error_event', channel: 'A', code: 'channel_not_found' }))
    .toContainEqual(expect.objectContaining({ type: 'unsubscribe', channel: 'A' }))
  expect(client.sync.get().channels.A.state).toBe('unavailable')
  expect(client.sync.getTimeline('A').get().status).toBe('unavailable')
  const count = client.allEffects.length
  await vi.advanceTimersByTimeAsync(60_000)
  expect(client.allEffects).toHaveLength(count)
  expect(await client.feed({ type: 'watch', channel: 'A' })).toContainEqual(
    expect.objectContaining({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribe', after_seq: 100 }))
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
  expect(client.sync.get().channels.A.state).toBe('ready')
  await client.sync.close()
})

it('ambiguous async error during rewatch reconnects without attributing it to the new subscription', async () => {
  const client = controllerClient()
  await ready(client)
  const old = client.sockets[0]
  await client.sync.unwatch('A')
  await client.sync.watch('A')
  const subscription = client.sync.get().channels.A.subscription!.id
  const effects = await client.feed({ type: 'error_event', channel: 'A', code: 'channel_not_found' })
  expect(effects).toContainEqual(expect.objectContaining({ type: 'wait', purpose: 'reconnect_backoff' }))
  expect(client.sync.get().channels.A.state).toBe('loading')
  expect(old.closed).toBe(true)
  await vi.advanceTimersByTimeAsync(500)
  await client.feed({ type: 'connection_ready' })
  expect(client.sync.get().channels.A.subscription!.id).not.toBe(subscription)
  old.onEvent({ type: 'error', channel_id: 'A', code: 'channel_not_found' })
  await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'A', caught_up_seq: 100 })
  expect(client.sync.get().channels.A.state).toBe('ready')
  // A genuine refusal is terminal on the fresh connection, just like an initial subscribe refusal.
  await client.feed({ type: 'error_event', channel: 'A', code: 'channel_not_found' })
  expect(client.sync.get().channels.A.state).toBe('unavailable')
  await client.sync.close()
})

it('ambiguous access-loss events during pending subscribe or rewatch reconnect with backoff', async () => {
  for (const phase of ['pending', 'rewatch']) {
    const client = controllerClient()
    if (phase === 'rewatch') { await ready(client); await client.sync.unwatch('A'); await client.sync.watch('A') }
    else {
      await client.feed({ type: 'session_start' }); await client.feed({ type: 'connection_ready' })
      const first = (await client.feed({ type: 'watch', channel: 'A' })).find(e => e.type === 'fetch_history')!
      await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(100)]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: first, messages: [record(100)], has_more: false })
    }
    const old = client.sockets[0]
    const effects = await client.feed({ type: 'channel_access_lost', channel: 'A' })
    expect(effects).toContainEqual(expect.objectContaining({ type: 'wait', purpose: 'reconnect_backoff' }))
    expect(old.closed).toBe(true); expect(client.sync.get().channels.A.state).not.toBe('unavailable')
    await client.sync.close()
  }
})

it('ignores access loss after unwatch without reconnecting', async () => {
  for (const phase of ['confirmed', 'pending']) {
    const client = controllerClient()
    try {
      await ready(client)
      const bLatest = (await client.feed({ type: 'watch', channel: 'B' })).find(e => e.type === 'fetch_history')!
      await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: ([record(1, 'B')]).at(-1)?.created_seq ?? 0,  type: 'history_result', respond_to: bLatest, messages: [record(1, 'B')], has_more: false })
      await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel: 'B', caught_up_seq: 1 })
      await client.sync.unwatch('A')
      if (phase === 'pending') {
        await client.sync.watch('A')
        await client.sync.unwatch('A')
      }
      const socket = client.sockets[0]
      const before = client.sync.get()
      expect(before.channels.A).toMatchObject({ watched: false, subscription: undefined })

      expect(await client.feed({ type: 'channel_access_lost', channel: 'A' })).toEqual([])
      expect(client.sync.get()).toBe(before)
      expect(socket.closed).toBe(false)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(client.sockets).toHaveLength(1)
      await client.feed({ type: 'message', kind: 'create', seq: (record(2, 'B')).created_seq, channel: 'B', message: record(2, 'B') })
      expect(client.sync.get().channels.B).toMatchObject({ state: 'ready', cursor: 2 })
    } finally {
      await client.sync.close()
    }
  }
})

it('A9 revoke hides timeline snapshots, drops live replay and gap-fill records, starts no history reads and still delivers C9', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    const bLatest = (await client.feed({ type: 'watch', channel: 'B' })).find(e => e.type === 'fetch_history')!
    await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 1, type: 'history_result', respond_to: bLatest, messages: [record(1, 'B')], has_more: false })
    await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'B', caught_up_seq: 1 })
    expect(client.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id100'])

    const effectsBefore = client.allEffects.length
    client.sync.channelAccess.revoke('A')

    // Subscription stays open until C9, while cached pre-revoke Messages are hidden.
    expect(client.allEffects.slice(effectsBefore).filter(e => e.type === 'unsubscribe' && e.channel === 'A')).toHaveLength(0)
    expect(client.sync.getTimeline('A').get()).toMatchObject({ status: 'ready', messages: [], hasOlder: false, loadingOlder: false })

    // Live, gap-triggering and replay records for A are dropped; B still updates normally.
    await client.feed({ type: 'message', kind: 'create', seq: 101, channel: 'A', message: record(101) })
    await client.feed({ type: 'message', kind: 'create', seq: 103, channel: 'A', message: record(103) })
    await vi.advanceTimersByTimeAsync(1_000)
    await client.sync.getTimeline('A').loadOlder()
    await client.sync.getTimeline('A').loadLatest()
    expect(client.allEffects.slice(effectsBefore).filter(e => e.type === 'fetch_history' && e.channel === 'A')).toHaveLength(0)
    expect(client.sync.get().channels.A.cursor).toBe(100)
    expect(client.sync.getTimeline('A').get().messages).toEqual([])

    await client.feed({ type: 'message', kind: 'create', seq: 2, channel: 'B', message: record(2, 'B') })
    expect(client.sync.getTimeline('B').get().messages.map(m => m.id)).toEqual(['id1', 'id2'])

    // C9 still reaches the open subscription.
    await client.feed({ type: 'channel_access_lost', channel: 'A' })
    expect(client.sync.get().channels.A.state).toBe('unavailable')
    expect(client.sync.getTimeline('A').get()).toMatchObject({ status: 'unavailable', messages: [] })
  } finally {
    await client.sync.close()
  }
})

it('re-grant after A9 revoke resets sync history and discards a late pre-revoke history response', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    void client.sync.getTimeline('A').loadOlder()
    await flush()
    const preRevokeOlder = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'before').at(-1)!
    expect(preRevokeOlder).toBeDefined()

    client.sync.channelAccess.revoke('A')
    expect(client.sync.getTimeline('A').get().messages).toEqual([])

    // Re-grant resets A and requests fresh latest history.
    client.sync.channelAccess.grant('A')
    await flush()
    const freshLatest = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'latest').at(-1)!
    expect(freshLatest).toBeDefined()
    const resolveFetch = (effect: typeof freshLatest, result: unknown) => (effect.resolve as (r: unknown) => void)(result)
    resolveFetch(freshLatest, { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 110, observed_seq: 110, messages: [record(110)], has_more: false } })
    await flush()
    expect(client.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id110'])

    // Late pre-revoke response is discarded after re-grant.
    resolveFetch(preRevokeOlder, { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 100, observed_seq: 100, messages: [record(99)], has_more: false } })
    await flush()
    expect(client.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id110'])
  } finally {
    await client.sync.close()
  }
})

it('an already-in-flight gap-fill page is discarded across A9 revoke and across re-grant', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    // Trigger a gap (seq 102 after cursor 100) and elapse the reorder grace timer so an after_seq gap-fill fetch starts.
    await client.feed({ type: 'message', kind: 'create', seq: 102, channel: 'A', message: record(102) })
    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    const gapFill = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'after').at(-1)!
    expect(gapFill).toBeDefined()
    const resolveFetch = (effect: typeof gapFill, result: unknown) => (effect.resolve as (r: unknown) => void)(result)

    // Case 1: revoke while gap-fill is in flight, then resolve gap-fill during A9-C9 interval.
    client.sync.channelAccess.revoke('A')
    resolveFetch(gapFill, {
      ok: true,
      data: {
        history_generation: '00000000-0000-4000-8000-000000000515',
        as_of_seq: 102,
        events: [{ kind: 'create', seq: 101, message: record(101) }],
        has_more: false,
      },
    })
    await flush()
    expect(client.sync.get().channels.A.cursor).toBe(100)
    expect(client.sync.getTimeline('A').get().messages).toEqual([])

    // Case 2: start another gap-fill after re-grant, revoke, re-grant again, and resolve the pre-revoke gap-fill late.
    client.sync.channelAccess.grant('A')
    await flush()
    const freshLatest1 = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'latest').at(-1)!
    resolveFetch(freshLatest1, { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 100, observed_seq: 100, messages: [record(100)], has_more: false } })
    await flush()
    await client.feed({ history_generation: '00000000-0000-4000-8000-000000000515', type: 'subscribed', channel_id: 'A', caught_up_seq: 100 })
    await client.feed({ type: 'message', kind: 'create', seq: 105, channel: 'A', message: record(105) })
    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    const preRevokeGapFill = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'after').at(-1)!
    expect(preRevokeGapFill).not.toBe(gapFill)

    client.sync.channelAccess.revoke('A')
    client.sync.channelAccess.grant('A')
    await flush()
    const freshLatest2 = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'latest').at(-1)!
    resolveFetch(freshLatest2, { ok: true, data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 120, observed_seq: 120, messages: [record(120)], has_more: false } })
    await flush()
    expect(client.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id120'])

    resolveFetch(preRevokeGapFill, {
      ok: true,
      data: {
        history_generation: '00000000-0000-4000-8000-000000000515',
        as_of_seq: 105,
        events: [{ kind: 'create', seq: 104, message: record(104) }],
        has_more: false,
      },
    })
    await flush()
    expect(client.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id120'])
  } finally {
    await client.sync.close()
  }
})

it('a late send ACK during the A9-C9 interval does not settle or remove the visible pending row', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    void client.sync.getTimeline('A').send('pending before revoke', { topic_name: 'T1' })
    await flush()
    const pendingBefore = client.sync.getTimeline('A').get().pending
    expect(pendingBefore).toHaveLength(1)
    expect(pendingBefore[0]).toMatchObject({ body: 'pending before revoke', status: 'sending' })
    const sendEffect = client.allEffects.filter(e => e.type === 'send' && e.channel === 'A').at(-1)!
    expect(sendEffect).toBeDefined()

    // Deliver A9 revoke, then resolve the pre-revoke send with a 201 ACK from the signed-in Member before C9.
    client.sync.channelAccess.revoke('A')
    ;(sendEffect.resolve as (r: unknown) => void)({
      ok: true,
      data: { ...record(101), sender: 'me', client_message_id: pendingBefore[0].clientMessageId, body: 'pending before revoke', topic_id: 'T1' },
    })
    await flush()

    // The pending row must stay intact during A9-C9 so the frozen Topic view does not change.
    expect(client.sync.getTimeline('A').get().pending).toHaveLength(1)
    expect(client.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'sending',
    })
    expect(client.sync.requestCount()).toBe(0)

    // C9 transitions the pending send to failed (discard-only).
    await client.feed({ type: 'channel_access_lost', channel: 'A' })
    expect(client.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'failed',
      retryable: false,
    })
  } finally {
    await client.sync.close()
  }
})

it('a late send refusal during the A9-C9 interval keeps the pending row frozen until C9 or gain', async () => {
  // Case 1: HTTP 403 refusal during A9-C9 keeps the pending row sending, then C9 marks it failed (discard-only).
  const c9Client = controllerClient()
  try {
    await ready(c9Client)
    void c9Client.sync.getTimeline('A').send('refused before C9', { topic_name: 'T1' })
    await flush()
    const pendingBefore = c9Client.sync.getTimeline('A').get().pending
    const sendEffect = c9Client.allEffects.filter(e => e.type === 'send' && e.channel === 'A').at(-1)!

    c9Client.sync.channelAccess.revoke('A')
    ;(sendEffect.resolve as (r: unknown) => void)({ ok: false, kind: 'http', status: 403, error: 'forbidden' })
    await flush()

    expect(c9Client.sync.get().channels.A.state).toBe('ready')
    expect(c9Client.sync.getTimeline('A').get().pending).toHaveLength(1)
    expect(c9Client.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'sending',
    })
    expect(c9Client.sync.requestCount()).toBe(0)

    await c9Client.feed({ type: 'channel_access_lost', channel: 'A' })
    expect(c9Client.sync.get().channels.A.state).toBe('unavailable')
    expect(c9Client.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'failed',
      retryable: false,
    })
  } finally {
    await c9Client.sync.close()
  }

  // Case 2: HTTP 403 refusal during A9-C9 followed by gain moves the pending row to retryable unknown.
  const gainClient = controllerClient()
  try {
    await ready(gainClient)
    void gainClient.sync.getTimeline('A').send('refused before gain', { topic_name: 'T1' })
    await flush()
    const pendingBefore = gainClient.sync.getTimeline('A').get().pending
    const sendEffect = gainClient.allEffects.filter(e => e.type === 'send' && e.channel === 'A').at(-1)!

    gainClient.sync.channelAccess.revoke('A')
    ;(sendEffect.resolve as (r: unknown) => void)({ ok: false, kind: 'http', status: 403, error: 'forbidden' })
    await flush()

    expect(gainClient.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'sending',
    })

    gainClient.sync.channelAccess.grant('A')
    await flush()
    const freshLatest = gainClient.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'latest').at(-1)!
    ;(freshLatest.resolve as (r: unknown) => void)({
      ok: true,
      data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 110, observed_seq: 110, messages: [record(110)], has_more: false },
    })
    await flush()

    expect(gainClient.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'failed',
      retryable: true,
    })
    expect(gainClient.sync.requestCount()).toBe(0)
  } finally {
    await gainClient.sync.close()
  }
})

it('repeated revoke and gain cycles remove completed and dropped requests from Rust', async () => {
  const client = controllerClient()
  try {
    await ready(client)
    const resolveEffect = (effect: (typeof client.allEffects)[number], result: unknown) =>
      (effect.resolve as (r: unknown) => void)(result)

    for (let cycle = 1; cycle <= 4; cycle++) {
      void client.sync.getTimeline('A').loadOlder()
      await flush()
      const staleOlder = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'before').at(-1)!

      client.sync.channelAccess.revoke('A')
      resolveEffect(staleOlder, {
        ok: true,
        data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 100 + cycle, observed_seq: 100 + cycle, messages: [record(90 + cycle)], has_more: true },
      })
      await flush()
      expect(client.sync.requestCount()).toBe(0)

      client.sync.channelAccess.grant('A')
      await flush()
      const freshLatest = client.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'latest').at(-1)!
      resolveEffect(freshLatest, {
        ok: true,
        data: { history_generation: '00000000-0000-4000-8000-000000000515', as_of_seq: 100 + cycle, observed_seq: 100 + cycle, messages: [record(100 + cycle)], has_more: true },
      })
      await flush()
      expect(client.sync.requestCount()).toBe(0)
    }
  } finally {
    await client.sync.close()
  }
})

it('redundant grant without prior revoke lets an in-flight send refusal or timeout reach Rust', async () => {
  // Case 1: server refusal reaches Rust and marks the pending row failed.
  const refusalClient = controllerClient()
  try {
    await ready(refusalClient)
    void refusalClient.sync.getTimeline('A').send('refused after redundant grant', { topic_name: 'T1' })
    await flush()
    const pendingBefore = refusalClient.sync.getTimeline('A').get().pending
    expect(pendingBefore).toHaveLength(1)
    expect(pendingBefore[0]).toMatchObject({ status: 'sending' })
    const sendEffect = refusalClient.allEffects.filter(e => e.type === 'send' && e.channel === 'A').at(-1)!
    expect(sendEffect).toBeDefined()

    refusalClient.sync.channelAccess.grant('A')
    ;(sendEffect.resolve as (r: unknown) => void)({ ok: false, kind: 'http', status: 400, error: 'validation_error' })
    await flush()

    expect(refusalClient.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'failed',
      retryable: false,
      failureCode: 'validation_error',
    })
    expect(refusalClient.sync.requestCount()).toBe(0)
  } finally {
    await refusalClient.sync.close()
  }

  // Case 2: request timeout reaches Rust and moves the pending row to retryable unknown instead of staying sending.
  const timeoutClient = controllerClient()
  try {
    await ready(timeoutClient)
    void timeoutClient.sync.getTimeline('A').send('timed out after redundant grant', { topic_name: 'T1' })
    await flush()
    const pendingBefore = timeoutClient.sync.getTimeline('A').get().pending
    expect(pendingBefore).toHaveLength(1)
    expect(pendingBefore[0]).toMatchObject({ status: 'sending' })

    timeoutClient.sync.channelAccess.grant('A')
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()

    expect(timeoutClient.sync.getTimeline('A').get().pending[0]).toMatchObject({
      clientMessageId: pendingBefore[0].clientMessageId,
      status: 'failed',
      retryable: true,
    })
    expect(timeoutClient.sync.requestCount()).toBe(1)
    expect(timeoutClient.sync.request(timeoutClient.sync.get().channels.A.pending[0].request)).toMatchObject({ timed_out: true })
  } finally {
    await timeoutClient.sync.close()
  }
})

it('redundant grant without prior revoke lets an in-flight gap-fill history result or failure reach Rust', async () => {
  // Case 1: in-flight gap-fill result is applied after a redundant grant.
  const okClient = controllerClient()
  try {
    await ready(okClient)
    await okClient.feed({ type: 'message', kind: 'create', seq: 102, channel: 'A', message: record(102) })
    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    const gapFill = okClient.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'after').at(-1)!
    expect(gapFill).toBeDefined()

    okClient.sync.channelAccess.grant('A')
    ;(gapFill.resolve as (r: unknown) => void)({
      ok: true,
      data: {
        history_generation: '00000000-0000-4000-8000-000000000515',
        events: [{ type: 'message', kind: 'create', seq: 101, message: record(101) }],
        has_more: false,
      },
    })
    await flush()

    expect(okClient.sync.get().channels.A.cursor).toBe(102)
    expect(okClient.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id100', 'id101', 'id102'])
    expect(okClient.sync.requestCount()).toBe(0)
  } finally {
    await okClient.sync.close()
  }

  // Case 2: in-flight gap-fill failure is forwarded to Rust so backoff schedules a replacement fetch.
  const failClient = controllerClient()
  try {
    await ready(failClient)
    await failClient.feed({ type: 'message', kind: 'create', seq: 102, channel: 'A', message: record(102) })
    await vi.advanceTimersByTimeAsync(1_000)
    await flush()
    const firstFill = failClient.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'after').at(-1)!
    expect(firstFill).toBeDefined()

    failClient.sync.channelAccess.grant('A')
    ;(firstFill.resolve as (r: unknown) => void)({ ok: false, kind: 'network' })
    await flush()

    await vi.advanceTimersByTimeAsync(5_000)
    await flush()
    const retryFill = failClient.allEffects.filter(e => e.type === 'fetch_history' && e.channel === 'A' && e.page === 'after').at(-1)!
    expect(retryFill).not.toBe(firstFill)

    ;(retryFill.resolve as (r: unknown) => void)({
      ok: true,
      data: {
        history_generation: '00000000-0000-4000-8000-000000000515',
        events: [{ type: 'message', kind: 'create', seq: 101, message: record(101) }],
        has_more: false,
      },
    })
    await flush()

    expect(failClient.sync.get().channels.A.cursor).toBe(102)
    expect(failClient.sync.getTimeline('A').get().messages.map(m => m.id)).toEqual(['id100', 'id101', 'id102'])
    expect(failClient.sync.requestCount()).toBe(0)
  } finally {
    await failClient.sync.close()
  }
})
