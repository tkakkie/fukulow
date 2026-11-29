export type ChannelAccessChange = {
  channelId: string
  revoked: boolean
  wasRevoked: boolean
  generation: number
  kind: 'revoke' | 'grant' | 'clear'
}

export type ChannelAccessSnapshot = {
  isCurrent(channelId: string): boolean
}

export type ChannelAccess = {
  isRevoked(channelId: string): boolean
  isUnavailable(channelId: string): boolean
  isBlocked(channelId: string): boolean
  generation(channelId: string): number
  isCurrent(channelId: string, expected: number): boolean
  defer<T>(channelId: string, expected: number, run: () => Promise<T>, fallback: T, extraCheck?: () => boolean): Promise<T>
  capture(): ChannelAccessSnapshot
  revoke(channelId: string): number
  grant(channelId: string): number
  clearRevoked(channelId: string): void
  setUnavailable(channelId: string, unavailable: boolean): void
  subscribe(listener: (change: ChannelAccessChange) => void): () => void
  reset(): void
}

type Entry = { revoked: boolean; unavailable: boolean; generation: number }

/** Per-Channel access state owner: tracks A9 revoke fences, C9 unavailability and monotonic access generations. */
export function createChannelAccess(): ChannelAccess {
  const entries = new Map<string, Entry>()
  const listeners = new Set<(change: ChannelAccessChange) => void>()

  const isRevoked = (channelId: string) => entries.get(channelId)?.revoked === true
  const isUnavailable = (channelId: string) => entries.get(channelId)?.unavailable === true
  const isBlocked = (channelId: string) => isRevoked(channelId) || isUnavailable(channelId)
  const generation = (channelId: string) => entries.get(channelId)?.generation ?? 0
  const isCurrent = (channelId: string, expected: number) => !isRevoked(channelId) && generation(channelId) === expected

  function notify(change: ChannelAccessChange) {
    for (const listener of [...listeners]) listener(change)
  }

  function transition(channelId: string, revoked: boolean, kind: ChannelAccessChange['kind']): number {
    const existing = entries.get(channelId)
    const wasRevoked = existing?.revoked === true
    const currentGeneration = existing?.generation ?? 0
    const nextGeneration = kind === 'grant' && !wasRevoked ? currentGeneration : currentGeneration + 1
    entries.set(channelId, { revoked, unavailable: existing?.unavailable === true, generation: nextGeneration })
    notify({ channelId, revoked, wasRevoked, generation: nextGeneration, kind })
    return nextGeneration
  }

  return {
    isRevoked,
    isUnavailable,
    isBlocked,
    generation,
    isCurrent,
    defer<T>(channelId: string, expected: number, run: () => Promise<T>, fallback: T, extraCheck?: () => boolean): Promise<T> {
      return Promise.resolve().then(() =>
        isCurrent(channelId, expected) && (extraCheck ? extraCheck() : true) ? run() : fallback,
      ).catch(() => fallback)
    },
    capture() {
      const captured = new Map<string, number>()
      for (const [id, entry] of entries) captured.set(id, entry.generation)
      return {
        isCurrent: (channelId: string) => !isRevoked(channelId) && (captured.get(channelId) ?? 0) === generation(channelId),
      }
    },
    revoke: (channelId: string) => transition(channelId, true, 'revoke'),
    grant: (channelId: string) => transition(channelId, false, 'grant'),
    clearRevoked(channelId: string) {
      if (!isRevoked(channelId)) return
      transition(channelId, false, 'clear')
    },
    setUnavailable(channelId: string, unavailable: boolean) {
      const existing = entries.get(channelId)
      if ((existing?.unavailable === true) === unavailable) return
      entries.set(channelId, { revoked: existing?.revoked === true, unavailable, generation: existing?.generation ?? 0 })
    },
    subscribe(listener: (change: ChannelAccessChange) => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reset() {
      entries.clear()
    },
  }
}
