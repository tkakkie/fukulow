export const prefetchHostFilename = 'first-paint-1343-host.json'

export type Affinity = { pid: number; cpus: number[] }
export type Placement = { browser: Affinity | null; app: Affinity | null; postgres: Affinity | null }
export type HostBoundary = {
  at: string
  idle: { load15: number; foreignContainers: string[] | null; workers: number[] | null }
  busy: {
    path: string; job: string; session: string
    marker: { text: string; identity: string } | null
    present: boolean | null
  } | null
}
export type RunHost = {
  version: 1
  run: { measuredAt: string; commit: string; sourceSha: string; imageDigest: string | null; arm: string }
  browser: { version: string; product: string; revision: string } | null
  before: HostBoundary
  after: HostBoundary
  placement: { before: Placement; after: Placement }
}

