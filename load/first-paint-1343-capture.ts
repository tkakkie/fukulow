import type { PendingPrefetchWork, PrefetchPurpose, TimelineReadReason } from '../web/src/prefetch-evidence.ts'

export type RequestStart = {
  id: number
  url: string
  reason: TimelineReadReason
  purpose: PrefetchPurpose
  at: number
  lineage: { intentId: number; attempt: number } | null
  afterCancel: boolean
  aborted: boolean
}

export type FetchGet = { url: string; requestId: number | null; reason: 'wasm' | null }
export type NetworkGet = {
  id: string
  url: string
  source: string
  reason: 'navigation' | 'asset' | null
  redirected: boolean
}
export type PendingSnapshot = PendingPrefetchWork & { at: number; intentId: number; controllers: number }

export type PageCapture = {
  version: 1
  intentId: number
  startedAt: number
  cancelledAt: number | null
  endedAt: number
  wallEndMs: number
  targetTimeline: string
  requests: RequestStart[]
  fetchGets: FetchGet[]
  cancel: { atCancel: PendingSnapshot; atEnd: PendingSnapshot } | null
}

export type RunCapture = PageCapture & { initialUrl: string; networkGets: NetworkGet[] }
