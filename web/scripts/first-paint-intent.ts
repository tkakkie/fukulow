export type FirstPageCall = { beforeClick: boolean; endMs: number; status: number }

export function parseIntentDelay(raw: string | undefined): number {
  const value = raw?.trim() || '0'
  const ms = Number(value)
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(ms) || ms > 30_000) {
    throw new Error('FIRST_PAINT_INTENT_DELAY_MS must be an integer from 0 through 30000')
  }
  return ms
}

export function classifyFirstPageCalls(calls: FirstPageCall[]) {
  const before = calls.filter(call => call.beforeClick)
  const after = calls.filter(call => !call.beforeClick)
  const success = (call: FirstPageCall) => call.status === 200
  const prefetched = before.find(success)
  const normal = after.find(success)
  return {
    prefetchRequests: before.length,
    selectionRequests: after.length,
    extraRequests: Math.max(0, calls.length - 1),
    hit: prefetched !== undefined && after.length === 0,
    endMs: normal?.endMs ?? prefetched?.endMs ?? null,
  }
}

export function selectFirstVisitTargetInPage({ orgA, targetChannelId, buttonSelector, topic, intentDelayMs }: {
  orgA: string; targetChannelId: string; buttonSelector: string; topic: boolean; intentDelayMs: number
}) {
  const btn = document.querySelector<HTMLButtonElement>(buttonSelector)
  if (!btn) return { ok: false as const, reason: 'target_channel_button_not_found' }
  const probe = (
    window as unknown as {
      __fp345?: {
        apiCalls: unknown[]
        beginPhase?: (opts: {
          expectedOrg: string
          expectedChannel?: string | null
          templateAnyChannel?: boolean
          expectedUrlPrefix?: string | null
          trackSkeleton?: boolean
          snapshotPreviousRows?: boolean
          topicView?: boolean
        }) => number
      }
    }
  ).__fp345
  const beginPhase = probe?.beginPhase
  if (!beginPhase) return { ok: false as const, reason: 'probe_not_ready' }
  const topicId = topic ? btn.dataset.topicId : undefined
  const channelPath = `/o/${orgA}/c/${targetChannelId}`
  const pathname = topicId ? `${channelPath}/t/${encodeURIComponent(topicId)}` : channelPath
  const apiChannel = `/api/v1/orgs/${orgA}/channels/${targetChannelId}`
  const read = topicId ? `${apiChannel}/topics/${encodeURIComponent(topicId)}/messages` : `${apiChannel}/timeline`
  const firstPage = topic || intentDelayMs > 0 ? { path: read, apiStartIndex: probe.apiCalls.length } : undefined
  const click = () => {
    if (!btn.isConnected) return { ok: false as const, reason: 'target_button_detached' }
    beginPhase({
      expectedOrg: orgA,
      expectedChannel: targetChannelId,
      templateAnyChannel: false,
      expectedUrlPrefix: pathname,
      trackSkeleton: false,
      snapshotPreviousRows: true,
      topicView: topic,
    })
    btn.click()
    return { ok: true as const, pathname, firstPage, topicId }
  }
  if (intentDelayMs === 0) return click()
  btn.dispatchEvent(new PointerEvent('pointerdown', {
    bubbles: true, cancelable: true, isPrimary: true, button: 0, buttons: 1, pointerType: 'mouse',
  }))
  return new Promise<ReturnType<typeof click>>(resolve => setTimeout(() => resolve(click()), intentDelayMs))
}
