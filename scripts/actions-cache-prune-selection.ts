export type CacheEntry = { id: number, key: string, ref: string, size_in_bytes: number,
  created_at: string, last_accessed_at: string }

const day = 24 * 3_600_000
export const rustIdle = day
// Cover the full 30-minute docker-cache.yml job, which touches blobs before creating the index.
const exportWindow = 30 * 60_000
const minimumWindowBlobs = 30

function mainEntries(entries: CacheEntry[]): CacheEntry[] {
  const unique = [...new Map(entries.map(entry => [entry.id, entry])).values()]
  return unique.filter(entry => entry.ref === 'refs/heads/main')
}

// A newer Swatinem/rust-cache key for the same job supersedes older ones, whichever hash changed.
const rustKey = /^(v0-rust-.+)-[0-9a-f]{8}-[0-9a-f]{8}$/

export function selectPrunable(entries: CacheEntry[], now: number): CacheEntry[] {
  const onMain = mainEntries(entries)
  const newest = new Map<string, number>()
  for (const entry of onMain) {
    const group = entry.key.match(rustKey)?.[1]
    if (group) newest.set(group, Math.max(newest.get(group) ?? 0, Date.parse(entry.created_at)))
  }
  return onMain.filter(entry => {
    const group = entry.key.match(rustKey)?.[1]
    // NaN timestamps compare false, so an unreadable entry is kept.
    return !!group && Date.parse(entry.created_at) < newest.get(group)!
      && now - Date.parse(entry.last_accessed_at) > rustIdle
  })
}

type BuildKitSelection = { blobs: CacheEntry[], indexes: CacheEntry[], skipped?: string }

export function selectBuildKit(entries: CacheEntry[], now: number): BuildKitSelection {
  const onMain = mainEntries(entries)
  const indexes = onMain.filter(entry => entry.key.startsWith('index-docker-'))
  if (indexes.length === 0) return { blobs: [], indexes: [], skipped: 'pruning skipped (no main index-docker-* entry)' }

  const newest = indexes.reduce((latest, index) => Math.max(latest, Date.parse(index.created_at)), -Infinity)
  if (!Number.isFinite(newest)) {
    return { blobs: [], indexes: [], skipped: 'pruning skipped (unreadable main index creation time)' }
  }
  const superseded = indexes.filter(entry =>
    Date.parse(entry.created_at) < newest && now - Date.parse(entry.last_accessed_at) > day)

  // BuildKit touches the referenced blobs during export before creating the index (#1333).
  const windowStart = newest - exportWindow
  const blobs = onMain.filter(entry => entry.key.startsWith('buildkit-blob-'))
    .map(entry => ({ entry, accessed: Date.parse(entry.last_accessed_at) }))
  const windowBlobs = blobs.filter(({ accessed }) => accessed >= windowStart && accessed <= newest).length
  if (windowBlobs < minimumWindowBlobs) {
    return { blobs: [], indexes: superseded,
      skipped: `blob pruning skipped (${windowBlobs} blobs in newest export window, need ${minimumWindowBlobs})` }
  }
  return { blobs: blobs.filter(({ accessed }) => accessed < windowStart && now - accessed > day)
    .map(({ entry }) => entry), indexes: superseded }
}
